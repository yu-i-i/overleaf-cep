import logger from '@overleaf/logger'
import { mergeFileItems, readReviewItems, readReviewObject, reviewStatuses } from './LLMComplianceResults.mjs'
import { DEFAULT_LIMITS } from '../../common/advanced-limits.mjs'
import { MIN_REVIEW_ANSWER_TOKENS, MAX_REVIEW_ANSWER_TOKENS, validReviewAnswerBudget } from '../../common/review-limits.mjs'
import { complianceReviewPrompt } from './LLMPrompts.mjs'
import Settings from '@overleaf/settings'
import { createLLMProvider, modelReasoningPolicy } from './LLMProviderFactory.mjs'
import { isModelUnavailable, providerErrorDetails, providerErrorStatus } from './LLMErrors.mjs'
import { expressify } from '@overleaf/promise-utils'
import SessionManager from '../../../../app/src/Features/Authentication/SessionManager.mjs'
import ProjectEntityHandler from '../../../../app/src/Features/Project/ProjectEntityHandler.mjs'
import { Worker } from 'node:worker_threads'
import { selectChatModel, modelIdForClient } from './LLMSettingsResolution.mjs'
import { getEffectiveLLMSettings } from './LLMEffectiveSettings.mjs'

// overleaf-lab: in-memory job queue for compliance reviews. A review sends the
// whole project to the LLM and can run for minutes, so we run one at a time per
// web process and let the client poll a job for progress, cancel, and result.
const jobs = new Map() // jobId -> job
const queue = [] // array of jobId, FIFO
let running = false // one review at a time
// overleaf-lab: keep finished jobs for 30 min so a re-poll after a tab switch still
// returns the result instead of a not_found. A large review can finish long after the
// user last looked at the panel, so the retention must be generous.
const JOB_TTL_MS = 30 * 60 * 1000

// Throughput estimates calibrate the per-pass safety timeout.
const FALLBACK_PREFILL_TPS = 80
const FALLBACK_GEN_TPS = 4

// A sufficiently large sample from a completed request calibrates subsequent
// timeouts. Small prompt-cache hits would distort the estimated input speed.
let measuredPrefillTps = null
let measuredGenTps = null

const STRONG_PREFILL_N = 2048
const STRONG_GEN_N = 256
const MIN_PREFILL_N = 64
const MIN_GEN_N = 8

function effectiveRates() {
  return {
    prefillTps: measuredPrefillTps || FALLBACK_PREFILL_TPS,
    genTps: measuredGenTps || FALLBACK_GEN_TPS,
  }
}

function recordTimings(timings) {
  if (!timings || typeof timings !== 'object') {
    return
  }
  const prefill = Number(timings.inputTokensPerSecond)
  const prefillN = Number(timings.inputTokens)
  const gen = Number(timings.outputTokensPerSecond)
  const genN = Number(timings.outputTokens)
  if (
    Number.isFinite(prefill) &&
    prefill > 0 &&
    (prefillN >= STRONG_PREFILL_N ||
      (measuredPrefillTps === null && prefillN >= MIN_PREFILL_N))
  ) {
    measuredPrefillTps = prefill
  }
  if (
    Number.isFinite(gen) &&
    gen > 0 &&
    (genN >= STRONG_GEN_N || (measuredGenTps === null && genN >= MIN_GEN_N))
  ) {
    measuredGenTps = gen
  }
}

const REVIEW_MIN_TIMEOUT_MS = 60 * 60 * 1000

// overleaf-lab: margin subtracted from the context headroom to cover what our token
// count cannot see (chat-template role markers, JSON grammar scaffolding).
const CONTEXT_SAFETY_MARGIN = 256

// The per-pass schema asks for working evidence before a verdict. Only the
// verdict, evidence and suggestion are included in the final report.
const REVIEW_ITEMS_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    items: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        properties: {
          analysis: { type: 'string' },
          requirement: { type: 'string' },
          status: { type: 'string', enum: reviewStatuses },
          evidence: { type: 'string' },
          suggestion: { type: 'string' },
        },
        required: ['analysis', 'requirement', 'status', 'evidence', 'suggestion'],
      },
    },
  },
  required: ['items'],
}

// overleaf-lab: schema for the final summary synthesis call (items in, 2-4 sentences out).
const REVIEW_SUMMARY_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: { summary: { type: 'string' } },
  required: ['summary'],
}

// overleaf-lab: system prompt for the verification pass. Not admin-editable on
// purpose: it is an internal safeguard, not review policy. The reviewer's job is to
// find violations; the verifier's job is to REFUTE them, because a false "missing"
// sends the author hunting for problems that do not exist (observed in practice: a
// quantity flagged as uncited that had its \cite right next to it).
const VERIFY_SYSTEM_PROMPT = `You are adversarially double-checking ONE finding produced by a compliance review of a LaTeX document. The finding either claims a guideline requirement is violated (status "missing" or "partial"), or claims compliance ("ok") but with evidence that a mechanical search flagged as suspect. Your job is to test whether the finding HOLDS UP: a false violation wastes the author's time, and a verdict propped up by fabricated evidence must not survive either.

You receive the DOCUMENT (files marked by "% ===== FILE: <path> =====" headers) and the FINDING as JSON, possibly followed by a NOTE listing how many of its quotes a mechanical search could not find.

For EVERY piece of quoted evidence in the finding, check in the DOCUMENT:
1. Does the quoted text actually appear (verbatim or nearly)?
2. Does it actually support the verdict in context? For a missing-citation claim, read the full sentence and its neighbours: a \\cite nearby refutes it. For an unsupported-qualitative-claim finding, numbers or a citation in the surrounding text refute it. For an "ok" finding, replace unfounded evidence with REAL evidence from the document, or downgrade the status if you cannot find any.

Then return ONE corrected item: keep only the claims that survive your check and drop the refuted ones from the evidence. If nothing of a violation survives, set status "ok" and let the evidence say the original finding did not hold up. If only part survives, choose "partial" or "missing" accordingly. Keep the evidence under about 500 characters. Use the same language as the finding.

Return ONLY a JSON object, with no preamble and no code fences, in exactly this shape:
{"items":[{"analysis":"what you re-checked and what you found","requirement":"the requirement, unchanged","status":"ok","evidence":"the surviving violations, or why the finding was rejected","suggestion":"a concrete suggestion (empty string when status is ok)"}]}`

// Personal rubrics can contain regular expressions. Run the scan outside
// the web event loop and stop slow patterns even if the review is cancelled.
async function scanRubric(docs, patterns, signal) {
  signal.throwIfAborted()
  const worker = new Worker(new URL('./LLMComplianceScan.mjs', import.meta.url), {
    workerData: { docs, patterns },
  })
  let timer, cancel
  try {
    return await new Promise((resolve, reject) => {
      cancel = () => reject(signal.reason)
      signal.addEventListener('abort', cancel, { once: true })
      timer = setTimeout(() => reject(new Error('Rubric scan timed out. Check the scan patterns.')), 5000)
      worker.once('message', resolve)
      worker.once('error', reject)
      worker.once('exit', () => reject(new Error('Rubric scan stopped unexpectedly')))
    })
  } finally {
    clearTimeout(timer)
    signal.removeEventListener('abort', cancel)
    await worker.terminate()
  }
}

// overleaf-lab: quote grounding. The judge itself can hallucinate evidence (observed:
// invented line numbers, quotes attributed to the wrong file), which is the failure
// mode that costs a report its credibility. Quotes are mechanically checkable: every
// quoted passage in an item's evidence is searched (whitespace/typography-normalized)
// in the assembled source. Ungrounded quotes flag the item for adversarial
// verification and, if they survive, a visible warning is appended to the evidence.
function normalizeForMatch(text) {
  return String(text || '')
    .replace(/[‘’‚]/g, "'")
    .replace(/[“”„«»]/g, '"')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase()
}

// overleaf-lab: pull the quoted passages out of an evidence string. Handles double
// quotes and guillemets anywhere, and single-quoted spans only when they close a
// chunk (Italian apostrophes make mid-chunk single quotes ambiguous). Short spans are
// ignored: grounding a 5-char quote proves nothing. Missing a quote here is harmless
// (it just goes unchecked); a false extraction could produce a false warning, so the
// rules stay conservative.
function extractQuotedSegments(evidence) {
  const segments = []
  // Typographic quotes/guillemets fold onto their straight forms FIRST, so the
  // extraction rules below see one quoting style regardless of what the model used.
  const text = String(evidence || '')
    .replace(/[“”„«»]/g, '"')
    .replace(/[‘’‚]/g, "'")
  for (const match of text.matchAll(/"([^"]{15,300})"/g)) {
    segments.push(match[1])
  }
  for (const chunk of text.split('|')) {
    const single = /'(.{15,300})'\s*$/.exec(chunk.trim())
    if (single) {
      segments.push(single[1])
    }
  }
  return segments
}

// overleaf-lab: models legitimately compress long quotes with internal ellipses
// ("first words ... last words"). The literal segment then never matches the source,
// which used to fire the ungrounded-quote warning on honest evidence. Each segment is
// split on its ellipses and every piece long enough to be probative is searched on
// its own; pieces too short to prove anything are dropped.
function splitOnEllipses(segment) {
  return String(segment)
    .split(/\[\s*\.{3,}\s*\]|\.{3,}|…/)
    .map(p => p.trim())
    .filter(p => p.length >= 15)
}

// A quoted passage is missing if any substantial piece is absent from the source.
function countUngroundedQuotes(evidence, normalizedSource) {
  let missing = 0
  for (const segment of extractQuotedSegments(evidence)) {
    const pieces = splitOnEllipses(segment)
    if (pieces.some(p => !normalizedSource.includes(normalizeForMatch(p)))) {
      missing += 1
    }
  }
  return missing
}

// overleaf-lab: repair LaTeX commands mangled by JSON string escapes. The JSON
// grammar cannot admit invalid escapes, so a model writing \ref unescaped ends up
// emitting the legal escape "\r" plus "ef", which parses to a control character and
// renders as "ef{...}" in the report (observed with two different models). CR, BS,
// FF and VT directly before a letter can only be that artifact and are always
// restored; LF and TAB can be legitimate whitespace, so they are restored only in
// front of common LaTeX command stems.
function repairJsonEscapeArtifacts(text) {
  return String(text || '')
    .replace(/\r(?=[A-Za-z])/g, '\\r')
    .replace(/[\b](?=[A-Za-z])/g, '\\b')
    .replace(/\f(?=[A-Za-z])/g, '\\f')
    .replace(/\v(?=[A-Za-z])/g, '\\v')
    .replace(/\n(?=ewcommand|ewline|ewpage|abla|onumber)/g, '\\n')
    .replace(/\t(?=ext|imes|heta|itle|oday)/g, '\\t')
}

// overleaf-lab: the "[per-file]" rubric marker. A requirement about diffuse text
// quality (spelling, tense coherence) checked in ONE pass over a whole thesis falls
// into the documented lost-in-the-middle failure: the model under-attends the middle
// of a long context and an "ok" under-covers the central chapters. Ending a rubric
// line with [per-file] makes that requirement run as one sub-pass per source file
// (each file alone in context, fully attended), merged into a single report item.
// Like the scan patterns, the marker lives in the rubric: policy, not code.
const PER_FILE_MARKER = /\s*\[\s*per[- ]file\s*\]\s*$/i

// overleaf-lab: split the rubric guidelines into individually checkable requirements,
// one model pass each. Rule (documented in the admin UI): one requirement per numbered
// line ("1.", "2)", ...); continuation lines belong to the requirement above; text
// before the first numbered line is a preamble repeated in every pass as context.
// Bulleted lines ("-", "*", "•") split too, but only when there are no numbered lines,
// so sub-bullets inside numbered requirements do not fragment them. A rubric with no
// recognizable structure degrades gracefully to today's single pass over the whole
// text, never to an arbitrary split.
function splitRubric(text) {
  const raw = String(text || '')
  const NUMBERED = /^\s*\d{1,3}[.)]\s+/
  const BULLET = /^\s*[-*•]\s+/
  const lines = raw.split('\n')
  const numberedCount = lines.filter(l => NUMBERED.test(l)).length
  const marker = numberedCount >= 2 ? NUMBERED : BULLET
  const requirements = []
  const preambleLines = []
  let current = null
  for (const line of lines) {
    if (marker.test(line)) {
      if (current) {
        requirements.push(current.join('\n').trim())
      }
      current = [line.trim()]
    } else if (current) {
      current.push(line)
    } else {
      preambleLines.push(line)
    }
  }
  if (current) {
    requirements.push(current.join('\n').trim())
  }
  if (requirements.length < 2) {
    return { preamble: '', requirements: [raw.trim()] }
  }
  return { preamble: preambleLines.join('\n').trim(), requirements }
}

// overleaf-lab: strip LaTeX line comments to save tokens. For each line, cut from
// the first unescaped `%` (a `%` not preceded by a backslash) to end of line, while
// keeping escaped `\%`. This is simple and conservative: it can over-strip inside
// verbatim environments, which is acceptable for a compliance review that only
// needs the prose/content, not byte-exact source.
function stripLatexComments(text) {
  return text
    .split('\n')
    .map(line => {
      let result = ''
      for (let i = 0; i < line.length; i++) {
        const ch = line[i]
        if (ch === '%' && (i === 0 || line[i - 1] !== '\\')) {
          break
        }
        result += ch
      }
      return result
    })
    .join('\n')
}

// overleaf-lab: characters per token for the FALLBACK size estimate, used only when the
// backend cannot count input tokens. The
// usual "4 chars per token" rule is calibrated on English prose; measured on a real
// LaTeX thesis the ratio was about 3.4, so 4 is optimistic. We use a slightly
// conservative 3.0: close enough not to refuse documents that would fit, low enough to
// still catch a gross overflow. An earlier 2.5 was too pessimistic and blocked a
// document that actually fitted, which is the worse failure since nothing downstream
// can correct a false refusal.
const REVIEW_CHARS_PER_TOKEN = 3.0

// overleaf-lab: rough token estimate used only to keep a single-pass review within
// the configured context window (and to size the progress estimate).
function estimateTokens(text) {
  return Math.ceil(String(text || '').length / REVIEW_CHARS_PER_TOKEN)
}

// overleaf-lab: first regex that matches wins; returns null when none does.
function firstNumber(text, patterns) {
  for (const pattern of patterns) {
    const match = pattern.exec(text)
    if (match) {
      const value = Number.parseInt(match[1], 10)
      if (Number.isFinite(value) && value > 0) {
        return value
      }
    }
  }
  return null
}

// overleaf-lab: turn a backend error body into something we can show the user. A
// context overflow is the common, actionable case: both llama.cpp and OpenAI report
// the prompt size and the context limit in the message, which is exactly what the user
// needs to decide between shortening the document and raising the context window.
// Returns { message, isContext, promptTokens, contextTokens }.
function parseBackendError(error) {
  const { message, type, code } = providerErrorDetails(error)
  const haystack = `${type} ${code} ${message}`.toLowerCase()
  const isContext =
    haystack.includes('exceed_context_size') ||
    haystack.includes('context_length_exceeded') ||
    haystack.includes('prompt is too long') ||
    haystack.includes('maximum context') ||
    haystack.includes('context window') ||
    (haystack.includes('context') &&
      (haystack.includes('exceed') ||
        haystack.includes('too long') ||
        haystack.includes('larger than')))

  const promptTokens = firstNumber(message, [
    /prompt is too long:\s*(\d+)\s*tokens/i,
    /n_prompt_tokens\s*=\s*(\d+)/i,
    /you requested\s+(\d+)\s+tokens/i,
    /requested\s+(\d+)\s+tokens/i,
  ])
  const contextTokens = firstNumber(message, [
    />\s*(\d+)\s*maximum/i,
    /n_ctx\s*=\s*(\d+)/i,
    /maximum context length is\s+(\d+)/i,
    /context (?:size|length)[^0-9]{0,24}(\d+)/i,
  ])

  return { message, isContext, promptTokens, contextTokens }
}

// overleaf-lab: unique id for a review job. Date.now/Math.random are fine here,
// this is normal Node code (not a security token).
function newJobId() {
  return `job-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`
}

// overleaf-lab: drop finished jobs (done/error/cancelled) that are older than the
// TTL, so the map does not grow unbounded across a long-lived process.
function sweepOldJobs() {
  const now = Date.now()
  for (const [id, job] of jobs) {
    const finished =
      job.status === 'done' ||
      job.status === 'error' ||
      job.status === 'cancelled'
    if (finished && job.finishedAt != null && now - job.finishedAt > JOB_TTL_MS) {
      jobs.delete(id)
    }
  }
}

// overleaf-lab: how many reviews are ahead of this job: the running one (if any)
// plus the queued jobs before it. A job that is not in the queue (running, about
// to run, or finished) has nothing ahead, so return 0.
function jobsAhead(jobId) {
  const idx = queue.indexOf(jobId)
  if (idx === -1) {
    return 0
  }
  return idx + (running ? 1 : 0)
}

// overleaf-lab: run the actual review work for one job. Returns a discriminated
// outcome: { type: 'done', result } on success, or { type: 'error', errorCode,
// message, ... } for a logical failure (too_long / model_unavailable /
// empty_document). Throws on an HTTP/parse failure or an abort (cancel or the
// review timeout); processQueue maps those to the 'cancelled' or 'failed' state.
async function performReview(job) {
  const { projectId, userId } = job

  // Resolve the current guidelines when the queued review actually starts.
  const settings = await getEffectiveLLMSettings(userId)
  const rubric = settings.complianceRubrics.find(r => r.id === job.rubricId)
  if (!rubric) {
    throw new Error('Rubric is no longer available')
  }

  // A queued review must respect the user's effective settings when it starts.
  if (Settings.llm?.enabled === false || !settings.reviewEnabled) {
    return { type: 'error', errorCode: 'disabled', message: 'The review feature is disabled' }
  }
  const signal = job.controller.signal
  if (!settings.llmApiUrl) {
    throw new Error('LLM backend is not configured')
  }
  const maxContextTokens = settings.maxContextTokens || DEFAULT_LIMITS.maxContextTokens
  // The effective settings include the built-in answer budget.
  const reviewMaxTokens = settings.reviewMaxTokens
  // Older settings allowed an answer limit below the minimum useful reserve.
  // Explain the configuration error without changing the saved spending cap.
  if (!validReviewAnswerBudget(reviewMaxTokens)) {
    return {
      type: 'error',
      errorCode: 'invalid_review_budget',
      message: `In AI Settings, open Advanced limits and set Review output to a value between ${MIN_REVIEW_ANSWER_TOKENS} and ${MAX_REVIEW_ANSWER_TOKENS} tokens.`,
    }
  }
  const reviewModel = selectChatModel(settings, job.model)
  if (!reviewModel || modelIdForClient(settings, reviewModel) !== job.model) {
    return { type: 'error', errorCode: 'model_unavailable', message: 'The selected chat model is unavailable' }
  }

  // Assemble the whole project into one LaTeX blob.
  const docsByPath = await ProjectEntityHandler.promises.getAllDocs(projectId)
  const docs = []
  for (const [docPath, value] of Object.entries(docsByPath || {})) {
    // overleaf-lab: getAllDocs is keyed by doc path; each value has a `lines`
    // array of strings. Be defensive: a value may be null.
    if (!value) {
      continue
    }
    const text = (value.lines || []).join('\n')
    if (!text.trim()) {
      continue
    }
    docs.push({ path: docPath, text })
  }

  // overleaf-lab: put the main file (the one containing \documentclass) first,
  // then the remaining docs sorted by path for a stable order.
  docs.sort((a, b) => {
    const aMain = a.text.includes('\\documentclass')
    const bMain = b.text.includes('\\documentclass')
    if (aMain && !bMain) {
      return -1
    }
    if (!aMain && bMain) {
      return 1
    }
    return a.path.localeCompare(b.path)
  })

  // overleaf-lab: strip LaTeX comments per source doc BEFORE prefixing the FILE
  // header, so the header lines (which themselves start with `%`) survive. Keep the
  // stripped per-file texts: the deterministic scan hints are computed on exactly
  // what the model will see.
  const strippedDocs = docs.map(d => ({
    path: d.path,
    text: stripLatexComments(d.text),
  }))
  const parts = strippedDocs.map(d => `% ===== FILE: ${d.path} =====\n${d.text}`)
  const assembled = parts.join('\n\n')
  if (!assembled.trim()) {
    return {
      type: 'error',
      errorCode: 'empty_document',
      message: 'The project has no text to review',
    }
  }

  const scanHints = await scanRubric(strippedDocs, rubric.scanPatterns, signal)

  // overleaf-lab: split the rubric into one requirement per pass (numbered/bulleted
  // lines; prose degrades to a single pass over the whole text). Resolved fresh per
  // job, so editing the rubric in the admin UI changes the NEXT review's pass count.
  const { preamble, requirements } = splitRubric(rubric.guidelines)

  // Context-window guard. Budget the WHOLE prompt against the configured context
  // window: document + rubric guidelines + system prompt + room for the JSON
  // answer. The rubric can be large, so it must count too, otherwise the document
  // could pass here and the full prompt still overflow. Counting ALL the guidelines
  // is a safe upper bound: each pass actually sends only one requirement.
  // Prefer the backend's exact count. Use the character estimate when
  // token counting is unavailable.
  const heuristicPromptTokens =
    estimateTokens(assembled) +
    estimateTokens(scanHints) +
    estimateTokens(rubric.guidelines) +
    estimateTokens(complianceReviewPrompt)
  const provider = await createLLMProvider(settings)
  let exactPromptTokens
  try {
    exactPromptTokens = await provider.countTokens(reviewModel,
      `${complianceReviewPrompt}\n${rubric.guidelines}\n${assembled}\n${scanHints}`,
      { signal, timeout: 5000 })
  } catch {
    signal.throwIfAborted()
  }
  const promptTokens = exactPromptTokens || heuristicPromptTokens
  logger.debug(
    { projectId, promptTokens, exact: exactPromptTokens != null, heuristicPromptTokens },
    '[LLM] compliance: prompt size'
  )
  // overleaf-lab: expose the size for the result metadata and error reports.
  job.documentTokensEstimate = promptTokens

  // Reserve room for the prompt and formatting before applying the
  // configured per-pass output limit.
  const headroom = maxContextTokens - promptTokens - CONTEXT_SAFETY_MARGIN
  const perPassBudget = Math.min(reviewMaxTokens, headroom)
  if (perPassBudget < MIN_REVIEW_ANSWER_TOKENS) {
    // overleaf-lab: report the minimum reserve too. Without it the UI could only
    // show "prompt / limit", which can look like it fits while the refusal is
    // really caused by the answer room pushing the total over.
    return {
      type: 'error',
      errorCode: 'too_long',
      message:
        'Document is too long for a single-pass review with the configured context window',
      documentTokensEstimate: promptTokens,
      maxContextTokens,
      reviewMaxTokens: MIN_REVIEW_ANSWER_TOKENS,
    }
  }

  // Build the per-pass request pieces. The document comes FIRST in the user message
  // so a backend prompt cache can reuse its prefill across passes: with the
  // requirement appended AFTER the document, passes 2..N only pay for their own few
  // hundred tokens instead of re-reading the whole project. The scan hints are
  // constant per job, so they live in the shared cached prefix too.
  const documentBlock = `DOCUMENT:\n${assembled}\n\n${scanHints}\n\n`
  const guidelinesFor = requirement =>
    `GUIDELINES (check ONLY these):\n${preamble ? `${preamble}\n` : ''}${requirement}`

  // overleaf-lab: per-pass safety timeout, SIZED FROM THE WORK with the old fixed
  // hour as the floor. The worst case per pass is a full document prefill (the
  // prompt cache makes later passes much cheaper, but a cap must not rely on that)
  // plus a full-budget generation. These fetches do not pass through nginx (the
  // client polls the job), so no proxy limit applies. Recomputed every pass, since
  // timings from completed passes refine the measured rates.
  const passTimeoutMs = () => {
    const rates = effectiveRates()
    const worstCaseMs =
      Math.round((promptTokens / rates.prefillTps) * 1000) +
      Math.round((perPassBudget / rates.genTps) * 1000)
    return Math.max(REVIEW_MIN_TIMEOUT_MS, Math.round(worstCaseMs * 1.5))
  }

  // Generation is authoritative for model aliases and for credentials with
  // access to a configured model but no permission to read the catalog.
  const stopOnError = err =>
    signal.aborted || providerErrorStatus(err) === 504 || isModelUnavailable(err)
  const generate = (body, activity = 'compliance') => {
    const { request } = modelReasoningPolicy(settings, reviewModel, activity)
    return provider.generate({ ...body, ...request }, { signal, timeout: passTimeoutMs() })
  }

  // A requirement and its optional retry share a deadline. Per-file checks
  // and verification get one attempt each.
  async function reviewPass(content, { verify = false, retryPass } = {}) {
    const ask = async text => {
      const response = await generate({
        model: reviewModel,
        messages: [
          { role: 'system', content: verify ? VERIFY_SYSTEM_PROMPT : complianceReviewPrompt },
          { role: 'user', content: text },
        ],
        maxTokens: perPassBudget,
        temperature: 0,
        jsonSchema: { name: 'compliance_review', schema: REVIEW_ITEMS_SCHEMA },
      }, verify ? 'compliance_verify' : 'compliance')
      recordTimings(response.timings)
      return response
    }
    const timeout = setTimeout(() => job.controller?.abort(), passTimeoutMs())
    try {
      const response = await ask(content)
      const items = readReviewItems(response.text)
      if (items || retryPass === undefined) return items
      logger.warn(
        { projectId, pass: retryPass, truncated: response.finishReason === 'length' },
        '[LLM] compliance: unusable pass, retrying once'
      )
      // Keep the system and document prefix stable for prompt caches.
      const retry = await ask(content + '\n\nEND OF GUIDELINES\nReturn at least one verdict for this requirement. Use na if unverifiable. Keep "analysis" under 80 words, use counts and quote at most three short examples.')
      return readReviewItems(retry.text)
    } finally {
      clearTimeout(timeout)
    }
  }

  // Use the same file scope for progress and for running each requirement.
  const checks = requirements.map(text => ({
    requirement: text.replace(PER_FILE_MARKER, '').trim(),
    perFile: strippedDocs.length > 1 && PER_FILE_MARKER.test(text),
  }))
  job.passesTotal = checks.reduce((n, check) => n + (check.perFile ? strippedDocs.length : 1), 0)

  // overleaf-lab: normalized source for the mechanical quote-grounding check.
  const normalizedSource = normalizeForMatch(assembled)

  const allItems = []
  for (const [i, { requirement, perFile }] of checks.entries()) {
    // A cancel can land BETWEEN passes; stop before spending another model call
    // (an in-flight fetch is aborted by the shared controller signal instead).
    if (job.status === 'cancelled') {
      throw new Error('review cancelled between passes')
    }
    job.currentRequirement = requirement.replace(/\s+/g, ' ').slice(0, 160)

    // overleaf-lab: [per-file] branch. One sub-pass per source file, each with
    // ONLY that file in context (fully attended, no lost-in-the-middle), merged
    // into a single report item. This deliberately gives up the shared document
    // cache prefix: the sub-pass prompts are small, so the total prefill is about
    // one extra read of the project. Each file gets one attempt. A failed
    // pass makes the requirement incomplete and preserves the other findings.
    if (perFile) {
      const fileResults = []
      for (let f = 0; f < strippedDocs.length; f++) {
        if (job.status === 'cancelled') {
          throw new Error('review cancelled between passes')
        }
        const doc = strippedDocs[f]
        job.currentRequirement = `${requirement} (file ${f + 1}/${strippedDocs.length}: ${doc.path})`
          .replace(/\s+/g, ' ')
          .slice(0, 160)
        const context =
          `DOCUMENT (one file of a larger project):\n% ===== FILE: ${doc.path} =====\n${doc.text}\n\n` +
          `GUIDELINES (check ONLY these, in THIS file only):\n${preamble ? `${preamble}\n` : ''}${requirement}`
        try {
          const first = (await reviewPass(context))?.[0]
          fileResults.push({
            path: doc.path,
            status: first?.status ?? 'failed',
            evidence: first ? repairJsonEscapeArtifacts(first.evidence).slice(0, 300) : 'Unusable answer for this file.',
            suggestion: repairJsonEscapeArtifacts(first?.suggestion).slice(0, 300),
          })
        } catch (err) {
          if (stopOnError(err)) {
            throw err
          }
          logger.warn(
            { projectId, pass: i, file: doc.path, err },
            '[LLM] compliance: per-file sub-pass failed'
          )
          fileResults.push({
            path: doc.path,
            status: 'failed',
            evidence: `check failed (HTTP ${providerErrorStatus(err)})`,
            suggestion: '',
          })
        }
        job.passesDone += 1
      }
      allItems.push(mergeFileItems(requirement, fileResults))
      continue
    }

    try {
      const items = await reviewPass(documentBlock + guidelinesFor(requirement), { retryPass: i })
      if (!items) {
        logger.warn(
          { projectId, pass: i },
          '[LLM] compliance: pass answer unusable twice, marking failed'
        )
        allItems.push({
          requirement: job.currentRequirement,
          status: 'failed',
          evidence: 'The model returned no usable verdict in either attempt.',
          suggestion: '',
        })
        continue
      }

      // Keep the verdict and compact supporting evidence in the report.
      for (const item of items) {
        allItems.push({
          requirement: repairJsonEscapeArtifacts(item.requirement) || job.currentRequirement,
          status: item.status,
          evidence: repairJsonEscapeArtifacts(item.evidence).slice(0, 600),
          suggestion: repairJsonEscapeArtifacts(item.suggestion).slice(0, 600),
        })
      }
    } catch (err) {
      // An abort (user cancel or the pass timeout) must stop the whole review;
      // other failures are reported on the affected requirement.
      if (stopOnError(err)) {
        throw err
      }
      const backendError = parseBackendError(err)
      if (backendError.isContext) {
        return {
          type: 'error',
          errorCode: 'too_long',
          message: 'The document is too long for the review model context window',
          documentTokensEstimate: backendError.promptTokens || promptTokens,
          maxContextTokens: backendError.contextTokens || maxContextTokens,
          reviewMaxTokens: perPassBudget,
        }
      }
      logger.warn({ projectId, pass: i, err }, '[LLM] compliance: pass failed')
      allItems.push({
        requirement: job.currentRequirement,
        status: 'failed',
        evidence: `The check failed (HTTP ${providerErrorStatus(err)})`,
        suggestion: '',
      })
    } finally {
      // Count unusable answers and early exits too.
      job.passesDone += 1
    }
  }
  job.currentRequirement = ''

  // overleaf-lab: adversarial verification. Reviewer verdicts on the hardest checks
  // (e.g. matching every number with a nearby \cite across a whole thesis) are
  // noisy, and a false "missing" is the most harmful outcome a review can produce.
  // Each selected item gets one dedicated pass (riding the same document
  // prompt-cache prefix) where the model must test whether the finding holds up;
  // refuted evidence is dropped, fully refuted findings flip to ok, and an "ok"
  // whose quotes fail the mechanical grounding check gets its evidence re-grounded
  // or its status downgraded. Best-effort: a failed verification keeps the original
  // finding. Clean OK items are not re-verified, since doubling the whole review's
  // cost to double-check its successes is not worth it.
  // overleaf-lab: mechanical quote grounding feeds the selection: an item whose
  // evidence quotes text the source does not contain is a judge hallucination
  // suspect REGARDLESS of its status, so an "ok" propped up by fabricated quotes
  // gets double-checked too. Negatives keep priority for the capped slots.
  // A verifier can re-check a verdict, but cannot recover a failed file pass.
  const groundingByItem = allItems.map(item =>
    item.status === 'failed' ? 0 : countUngroundedQuotes(item.evidence, normalizedSource)
  )
  const maxVerifications = settings.reviewMaxVerifications ?? DEFAULT_LIMITS.reviewMaxVerifications
  const indicesToVerify = []
  for (const [k, item] of allItems.entries()) {
    if (
      indicesToVerify.length < maxVerifications &&
      (item.status === 'missing' || item.status === 'partial')
    ) {
      indicesToVerify.push(k)
    }
  }
  for (const [k] of allItems.entries()) {
    if (
      indicesToVerify.length < maxVerifications &&
      !indicesToVerify.includes(k) &&
      groundingByItem[k] > 0
    ) {
      indicesToVerify.push(k)
    }
  }
  if (indicesToVerify.length > 0) {
    // Extend the pass count so the progress bar reports the extra work honestly.
    job.passesTotal += indicesToVerify.length
    for (const idx of indicesToVerify) {
      if (job.status === 'cancelled') {
        throw new Error('review cancelled between passes')
      }
      const finding = allItems[idx]
      job.currentRequirement = `Double-check: ${finding.requirement}`
        .replace(/\s+/g, ' ')
        .slice(0, 160)

      const { requirement, status, evidence, suggestion } = finding
      const missing = groundingByItem[idx]
      const context = documentBlock +
        `FINDING (verify it against the DOCUMENT above):\n${JSON.stringify({ requirement, status, evidence, suggestion })}` +
        (missing ? `\n\nNOTE: a mechanical text search could NOT find ${missing} of the quoted passage(s) verbatim in the document. Treat those quotes as suspect.` : '')
      try {
        const verified = (await reviewPass(context, { verify: true }))?.[0]
        if (verified) {
          allItems[idx] = {
            requirement: finding.requirement,
            status: verified.status,
            evidence: repairJsonEscapeArtifacts(verified.evidence || finding.evidence).slice(0, 600),
            suggestion: repairJsonEscapeArtifacts(verified.suggestion).slice(0, 600),
          }
          if (allItems[idx].evidence !== evidence) {
            groundingByItem[idx] = countUngroundedQuotes(allItems[idx].evidence, normalizedSource)
          }
        } else {
          logger.warn({ projectId }, '[LLM] compliance: unusable verification, keeping the finding')
        }
      } catch (err) {
        if (stopOnError(err)) {
          throw err
        }
        logger.warn(
          { projectId, err },
          '[LLM] compliance: verification pass failed, keeping the finding'
        )
      }
      job.passesDone += 1
    }
    job.currentRequirement = ''
  }

  // overleaf-lab: final grounding annotation on whatever evidence survived: a quote
  // the mechanical search cannot find in the source is flagged to the reader
  // instead of standing in the report as false authority.
  for (const [idx, item] of allItems.entries()) {
    const missing = groundingByItem[idx]
    if (missing > 0) {
      item.evidence = `${item.evidence} [warning: ${missing} quoted passage${
        missing === 1 ? '' : 's'
      } not found verbatim in the source]`
    }
  }

  const result = {
    rubric: { id: rubric.id, name: rubric.name },
    model: reviewModel,
    documentTokensEstimate: promptTokens,
    maxContextTokens,
    summary: '',
    items: allItems,
  }
  // A generated summary can mistake technical failures for a clean review.
  // The pane and download show the incomplete status and all usable results.
  if (allItems.some(item => item.status === 'failed')) return { type: 'done', result }

  // Synthesize the overall summary from the verified items alone.
  try {
    const summaryBody = {
      model: reviewModel,
      messages: [
        {
          role: 'system',
          content:
            'You summarize the outcome of a compliance review of a LaTeX document against writing guidelines. Given the review items, write a 2 to 4 sentence overall assessment IN THE SAME LANGUAGE as the items, mentioning the main problems found (or that none were found). Return ONLY a JSON object shaped {"summary": "..."}.',
        },
        {
          role: 'user',
          content: JSON.stringify({
            rubric: rubric.name,
            items: allItems.map(it => ({
              requirement: it.requirement,
              status: it.status,
              evidence: it.evidence.slice(0, 200),
            })),
          }),
        },
      ],
      maxTokens: settings.reviewSummaryMaxTokens ?? DEFAULT_LIMITS.reviewSummaryMaxTokens,
      temperature: 0.2,
      jsonSchema: { name: 'compliance_summary', schema: REVIEW_SUMMARY_SCHEMA },
    }
    const { text } = await generate(summaryBody, 'compliance_summary')
    result.summary = repairJsonEscapeArtifacts(readReviewObject(text)?.summary)
  } catch (err) {
    if (stopOnError(err)) {
      throw err
    }
    logger.warn({ projectId, err }, '[LLM] compliance: summary synthesis failed')
  }

  return { type: 'done', result }
}

// overleaf-lab: run the next queued job, one at a time. Recurse to skip missing or
// already-cancelled jobs, and always try the next job in a finally so a single job
// failure never stalls the queue.
async function processQueue() {
  if (running || queue.length === 0) {
    return
  }

  const jobId = queue.shift()
  const job = jobs.get(jobId)
  if (!job || job.status === 'cancelled') {
    // overleaf-lab: skip a job that vanished or was cancelled while queued.
    return processQueue()
  }

  running = true
  job.status = 'running'
  job.startedAt = Date.now()
  job.controller = new AbortController()

  try {
    const outcome = await performReview(job)
    // overleaf-lab: a cancel may have landed mid-run; if so, keep 'cancelled'.
    if (job.status !== 'cancelled') {
      if (outcome.type === 'done') {
        job.status = 'done'
        job.result = outcome.result
      } else {
        job.status = 'error'
        job.errorCode = outcome.errorCode
        job.message = outcome.message
        if (outcome.errorCode === 'too_long') {
          job.documentTokensEstimate = outcome.documentTokensEstimate
          job.reviewMaxTokens = outcome.reviewMaxTokens
          job.maxContextTokens = outcome.maxContextTokens
        }
      }
    }
  } catch (err) {
    // overleaf-lab: cancel aborts the controller after setting status
    // 'cancelled', so keep that; any other throw (the review timeout abort or an
    // HTTP/parse failure) becomes a generic 'failed'.
    if (job.status !== 'cancelled') {
      job.status = 'error'
      const unavailable = isModelUnavailable(err)
      job.errorCode = unavailable ? 'model_unavailable' : 'failed'
      job.message = unavailable
        ? 'The configured review model is not available on the backend'
        : 'The review request failed or timed out'
      logger.error(
        { projectId: job.projectId, userId: job.userId, err },
        '[LLM] compliance: review job failed'
      )
    }
  } finally {
    job.finishedAt = Date.now()
    running = false
    job.controller = null
    processQueue().catch(err => {
      logger.error({ err }, '[LLM] compliance: failed to continue the queue')
    })
  }
}

async function getRubrics(req, res) {
  const settings = await getEffectiveLLMSettings(SessionManager.getLoggedInUserId(req.session), { includeApiKey: false })
  if (!settings.reviewEnabled) {
    return res.json({ rubrics: [] })
  }
  const rubrics = settings.complianceRubrics
  // overleaf-lab: expose names only, never the guidelines text, to the project UI.
  res.json({ rubrics: rubrics.map(r => ({ id: r.id, name: r.name })) })
}

// overleaf-lab: enqueue a review and return its job id. Always answers HTTP 200;
// success vs a logical error is distinguished by the `ok` field.
async function startReview(req, res) {
  // 1. Service disabled globally.
  if (Settings.llm && !Settings.llm.enabled) {
    return res.json({ ok: false, error: 'disabled', message: 'LLM service is disabled' })
  }

  // 2. Request context and effective settings.
  const projectId = req.params.Project_id
  const userId = SessionManager.getLoggedInUserId(req.session)
  const settings = await getEffectiveLLMSettings(userId, { includeApiKey: false })
  if (!settings.reviewEnabled) {
    return res.json({ ok: false, error: 'disabled', message: 'The review feature is disabled' })
  }
  const { rubricId } = req.body || {}

  logger.debug({ projectId, userId, rubricId }, '[LLM] compliance: start requested')

  // 3. Validate the rubric before enqueueing.
  const rubrics = settings.complianceRubrics
  if (!rubrics.some(r => r.id === rubricId)) {
    return res.json({ ok: false, error: 'no_rubric', message: 'Unknown or missing rubric' })
  }

  // 4. Effective backend configuration must at least have a URL.
  if (!settings.llmApiUrl) {
    return res.json({ ok: false, error: 'not_configured', message: 'LLM backend is not configured' })
  }

  // Keep this review on the model visible when Start was pressed, even
  // while the account preference is still being saved or another job runs.
  const requested = req.body.model
  const model = selectChatModel(settings, requested)
  if (!model || (requested && requested !== modelIdForClient(settings, model))) {
    return res.json({ ok: false, error: 'model_unavailable', message: 'The selected chat model is unavailable' })
  }

  // 5. Create and enqueue the job.
  sweepOldJobs()
  const job = {
    id: newJobId(),
    projectId,
    userId,
    rubricId,
    model: modelIdForClient(settings, model),
    status: 'queued',
    result: null,
    errorCode: null,
    message: null,
    documentTokensEstimate: null,
    maxContextTokens: null,
    reviewMaxTokens: null,
    controller: null,
    startedAt: null,
    finishedAt: null,
    // overleaf-lab: pass-based progress (one model call per requirement),
    // filled in by performReview and read by the status endpoint.
    passesTotal: null,
    passesDone: 0,
    currentRequirement: '',
  }
  jobs.set(job.id, job)
  queue.push(job.id)
  // overleaf-lab: kick the queue; it runs to its first await, so if nothing else
  // is running this job may already be 'running' by the time we respond.
  processQueue()

  return res.json({
    ok: true,
    jobId: job.id,
    status: job.status,
    position: jobsAhead(job.id),
  })
}

// overleaf-lab: report a job's state. Always HTTP 200; a missing/foreign/expired
// job is reported as ok:false error:'not_found'.
async function statusReview(req, res) {
  const job = jobs.get(req.params.jobId)
  const userId = SessionManager.getLoggedInUserId(req.session)
  if (!job || job.userId !== userId) {
    return res.json({ ok: false, error: 'not_found', message: 'Review not found or expired' })
  }

  switch (job.status) {
    case 'queued':
      return res.json({ ok: true, status: 'queued', position: jobsAhead(job.id) })
    case 'running': {
      // overleaf-lab: pass-based progress. Each requirement is checked by its
      // own model call, so the bar reports REAL progress (passes completed over
      // total) instead of a time estimate. Before the rubric is split we are
      // still assembling the document: report 'preparing'.
      if (!job.passesTotal) {
        return res.json({ ok: true, status: 'running', phase: 'preparing' })
      }
      return res.json({
        ok: true,
        status: 'running',
        phase: job.passesDone >= job.passesTotal ? 'summarizing' : 'checking',
        passesDone: job.passesDone,
        passesTotal: job.passesTotal,
        currentRequirement: job.currentRequirement || '',
        elapsedMs: Date.now() - job.startedAt,
      })
    }
    case 'done':
      return res.json({ ok: true, status: 'done', result: job.result })
    case 'error':
      return res.json({
        ok: true,
        status: 'error',
        errorCode: job.errorCode,
        message: job.message,
        documentTokensEstimate: job.documentTokensEstimate,
        maxContextTokens: job.maxContextTokens,
        reviewMaxTokens: job.reviewMaxTokens,
      })
    case 'cancelled':
      return res.json({ ok: true, status: 'cancelled' })
    default:
      return res.json({ ok: false, error: 'not_found', message: 'Review not found or expired' })
  }
}

// overleaf-lab: cancel a job. Idempotent and never errors, so a keepalive/beacon
// call on page unload stays simple. Only the owner can cancel.
async function cancelReview(req, res) {
  const job = jobs.get(req.params.jobId)
  const userId = SessionManager.getLoggedInUserId(req.session)
  if (job && job.userId === userId) {
    if (job.status === 'queued') {
      // overleaf-lab: pull it out of the queue so it never runs.
      const idx = queue.indexOf(job.id)
      if (idx !== -1) {
        queue.splice(idx, 1)
      }
      job.status = 'cancelled'
      job.finishedAt = Date.now()
    } else if (job.status === 'running') {
      // overleaf-lab: mark cancelled first, then abort so processQueue keeps
      // 'cancelled' instead of turning the abort into 'failed'. The finally in
      // processQueue sets finishedAt.
      job.status = 'cancelled'
      if (job.controller) {
        job.controller.abort()
      }
    }
    // done/error/cancelled: no-op.
  }
  return res.json({ ok: true })
}

export default {
  getRubrics: expressify(getRubrics),
  startReview: expressify(startReview),
  statusReview: expressify(statusReview),
  cancelReview: expressify(cancelReview),
}
