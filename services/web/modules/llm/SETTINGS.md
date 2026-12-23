# LLM configuration

## Runtime configuration

Enable the integration with `LLM_ENABLED=true`. Set `LLM_ALLOW_USER_SETTINGS=true` to allow users to configure personal providers. Both flags default to disabled. The site configuration page is `/admin/llm/settings`; the personal page is `/user/llm-settings`.

MongoDB stores the site configuration in `llmSettings`, document `_id: "site"`, under `settings`. Personal settings use `users.llm.settings`, with the same flat field names. `users.llm.useOwnSettings` activates the personal overrides. Disabling it retains the configuration. Each settings record has a `revision` for concurrent writes. No additional index is required. `users.llm.selectedModel` is the account's preferred chat model (set when a model is explicitly selected); an unavailable preference falls back to the first allowed model. Previous browser-only model preferences are ignored.

| Fields inside `settings` | Scope |
| --- | --- |
| `llmApiUrl`, `provider`, `llmApiKey`, `allowedModels`, `availableModels` | Site and personal |
| `completionModel` | Site and personal |
| `completionEnabled`, `reviewEnabled` | Site and personal |
| `maxContextTokens`, `reviewMaxTokens` | Site and personal settings default to 32,000 and 12,000. The review answer budget must be an integer from 2,000 to 128,000. Update older values outside this range in AI Settings. |
| `authorPreferences` | Site and personal |
| `reasoningCatalog` | Capabilities found by the model scan |
| `reasoningSettings` | Site and personal overrides by activity |
| `complianceRubrics`, `providerWebSearchEnabled`, `documentContextBytes` | Site and personal. Provider search defaults off. Document inspection defaults to 32768 bytes, maximum 262144. |

Selecting at least one chat model enables chat and unlocks the feature switches. Without a selected model all features are off. **Use my own AI settings** shows or hides all personal settings tabs. Save to activate the change.

Provider web search is available on the official OpenAI and Anthropic HTTPS endpoints. A supported personal connection inherits the site's effective search setting, which is off if the site connection lacks search. The user can then enable it. An unsupported personal connection always disables search. The selected model must also support search.

The existing minimum of 2,000 answer tokens reserves space for a compliance verdict and its evidence. A smaller stored limit produces a settings error before review. No stored limit is raised automatically.

Compliance review distinguishes an explicit N/A verdict from a failed check. Unusable whole-document verdicts get one retry. A failed file check marks the requirement as failed and retains findings from other files. The panel and HTML report flag incomplete results and omit the generated summary.

New personal saves omit settings matching the effective site defaults. Changing the provider, endpoint or key keeps the connection and model choices together. With the shared connection, a personal inline choice leaves the chat list inherited. Changing the rubric list overrides it for that account, including an explicit empty list. Custom scan patterns run in a worker with a five-second timeout. Application prompts are fixed in the backend. The optional authorPreferences field defaults to an empty string; personal settings inherit the site value unless overridden (an explicit empty string clears inherited preferences). Preferences guide ordinary chat and selection writing actions, not proofreading, OCR and LaTeX conversion, PDF layout review, compile fixes, inline completion or compliance review. Compliance rubrics remain configurable. There is no runtime environment fallback for provider connection details, model lists, author preferences or review budgets.

## Advanced limits

System and personal settings offer the same controls and ranges. **Restore defaults** affects only **Advanced limits**. Use **Save Settings** to apply the reset. A system reset restores the built-in values. A personal reset resumes inheritance of each current system value, even with a different provider. Changing one personal limit leaves the others inherited.

Use the defaults unless you know the model’s capacity. Increase one limit at a time and compare the time to a usable result on the same inputs. A large output allowance can exceed the model’s context window. A small allowance can cut off a correction or a conversion.

| Group | What the limits control |
| --- | --- |
| Chat and writing | Output per response, model rounds per document turn, numbered source bytes per read and a soft character budget for history. The latest exchange stays intact. Earlier edit records have a separate allowance of the same size. |
| PDF review and conversion | Review output, rounds and total inspection bytes including metadata. The total is also bounded by the document budget plus 6,000 bytes. A single PDF source read is limited to 6,000 bytes or the smaller document budget. OCR, LaTeX conversion and each continuation use the conversion output limit. |
| Reasoning | The standard and extra budgets apply only when the chosen activity and provider request numeric reasoning tokens. Extra effort is specific to adaptive PDF review. Providers can adjust or omit unsupported budgets. Leave space for the answer in the output limit. |
| Error Assistant | Output per response and model rounds for one diagnostic, including the final suggestion. |
| Inline completion | Pause before an automatic request, initial output and one optional retry. A retry needs an empty length-limited response and a larger retry budget. Reload the editor after changing the pause. |
| Compliance Review | Model context capacity, output per pass, number of findings to verify and summary output. Zero verifications skips the additional model calls. The source and a safety margin must still leave at least 2,000 tokens for an evaluation. |

One round means one model response, which may contain several tool calls. The count includes the final round in chat and the two rounds reserved for completing a PDF review. Attachment routing, provider compatibility retries and individual tool calls are separate. Upload and project file size limits, web access limits, timeouts, proposal validation, tool batch sizes and the reserved final rounds stay fixed.

The form sends a `limits` object with only the values that differ from the defaults. An empty object resets this tab. The server stores the values under flat field names, preserving existing document and review budgets without a migration. Older clients that omit `limits` retain saved values and may still submit the three previous fields. The shared definitions in [common/advanced-limits.mjs](common/advanced-limits.mjs) supply defaults and integer ranges to the form and the server.

## Error Assistant

Each selected log entry starts an independent turn with the selected chat model and the Error Assistant reasoning and output limits. The model receives the diagnostic, the editor hint when available and numbered source excerpts. For local typesetting issues it starts with the reported neighborhood. It can use the same project inspection tools as chat, batch reads, search across files, retrieve the full diagnostics and request a mapped PDF image for a typesetting issue on a fresh build. Chat history, attachments and web search stay outside the investigation.

Citation searches pass matching keys and source excerpts to the model. If the key is missing, up to five nearby spellings can include different years. The model should check publication details, uses and database declarations before proposing changes. Similarity alone never changes a key.

A suggestion can group related edits across existing project documents. The server verifies all targeted lines against the inspected source. The editor checks the reviewed documents before applying or undoing the group. Compilation is manual. If the endpoint explicitly rejects native tools on the first request, one structured response can propose a local correction using only the supplied excerpts.

## Reasoning policy

The **Reasoning** tab appears when a selected model supports reasoning controls. Enable **Use my own AI settings** to edit personal choices. If a model requires capability discovery, scan for models before selecting it. Changing the endpoint, provider or key clears the previous scan.

Compliance review uses the chat model selected when the review starts. An unavailable queued model stops the review. The previous separate review model is ignored and removed on the next save. Inline completion uses the first available model until another is selected. Use **Features** to turn it off. A previous **Disabled** choice keeps the feature off.

Chat, chat about a selection and inline completion use the selected model's reasoning preset. The **Error Assistant** setting applies only to suggestions from the compilation log. Writing actions and document reviews retain their own controls when a selected model supports them.

| Activity | Built-in setting |
| --- | --- |
| Grammar and punctuation, rephrasing, compliance summary | None |
| Shortening, scientific rewriting, summarization | Low |
| OCR and LaTeX conversion | None |
| Explanation, Error Assistant, compliance evaluation, compliance verification | Model default |
| PDF layout review | Adaptive |

**Model default** sends no reasoning control on ordinary requests. **None** disables reasoning when supported and otherwise asks for the lowest available level. **Low** requests low effort or the closest supported level. A separate bounded recovery is available for chat replies that exhaust the output limit through reasoning.

**OCR and LaTeX conversion** accepts images and PDFs. Sending an attachment without instructions converts it to LaTeX in one request. To get plain text, ask for a plain-text transcription. Both formats use the same setting, stored under the existing `pdf_conversion` key. The former `ocr` override is ignored. The default is **None**.

For an instruction with an attachment, the chat model identifies the operation and destination using its own reasoning preset. A recognized conversion sends the whole attachment once. Ordinary questions and requests needing document tools, such as a custom figure with a caption and package changes, continue through chat. A simple picture insertion builds a LaTeX reference without a second inference request.

Generated content streams into a bounded preview. With no destination, the pending insertion follows the active cursor. Review the preview and choose **Apply** or **Reject**. A local picture is uploaded to the project only on insertion or approval. Undo removes the reference and retains the uploaded file. Partial conversions show the stop reason and offer the same insertion or approval controls as completed conversions. Empty or blocked results and unavailable destinations remain read-only. There are no conversion checkpoints, automatic test builds or command corrections.

Before insertion or approval, **Continue** asks the selected model to locate the draft’s ending in the original attachment and finish the conversion. Each click uses the conversion effort and one model request. The model receives the attachment, original instruction and up to 2,048 characters of prior output. It must repeat a short exact overlap, which is removed before joining. Check the join against the original, especially when passages repeat. Cancellation or a failed match leaves the draft available. Clearing the conversation or reloading the editor ends this option.

**Adaptive** is available only for PDF layout review. Inspection starts at minimum effort. A body read, overlap with a mapped location or a final proposal can request low effort. The model or a repeated source read with useful evidence can trigger one higher-effort request. A pair of unsuccessful searches does not trigger escalation. A final written fallback uses the initial effort. A fixed PDF choice applies throughout the review, including the final report.

**Restore defaults** resets the visible activities to the built-in settings on the admin page and the current site settings on the personal page. Click **Save Settings** to apply changes. Personal overrides are stored independently for each activity. For example, a personal choice of Model default overrides a site setting of Low. Resetting that choice restores inheritance. Disabling personal settings retains saved preferences.

The optional `reasoningSettings` object stores only overrides. An omitted object leaves existing preferences unchanged. An empty object clears them. There is no database migration. The server validates keys and values against `common/reasoning-settings.mjs`. Each provider translates the selected effort and applicable budgets into request parameters and handles rejections. Servers may accept and ignore a control.

## Connection upgrades

When upgrading from protocol-based settings (`llmApiType`), select the provider, scan models and save the configured connection. Existing URLs and encrypted keys are retained for the same endpoint on initial selection; legacy catalogs are not reused as capability evidence. No automatic provider inference or new environment variables are introduced.

Legacy editable prompts are ignored immediately and discarded on the next corresponding settings save. They are not automatically copied into authorPreferences; transfer only genuine style or language preferences manually.

Raster image generation is no longer supported. Old image settings are ignored, and are discarded when the corresponding site or personal settings are next saved. Existing project files are not changed.

## Environment variables

| Variable | Effect |
| --- | --- |
| `LLM_ENABLED` | Activate integration (`true`) |
| `LLM_ALLOW_USER_SETTINGS` | Permit personal configuration (`true`) |
| `LLM_WEB_SEARCH_ENABLED` | Enable server-side SearXNG search (`true`) |
| `LLM_WEB_SEARCH_URL` | SearXNG base URL; required for server search |
| `LLM_WEB_FETCH_ENABLED` | Enable restricted webpage retrieval (`true` in both web and linked-url-proxy) |
| `LLM_WEB_FETCH_ALLOWED_HOSTS` | Optional host/subdomain allowlist in linked-url-proxy, comma/space separated |
| `LINKED_URL_PROXY_HOST` | Existing shared proxy hostname, default `127.0.0.1`, port 3066 in standard configuration |
| `TOKEN_CIPHER_FILE` | Existing shared credential key file; default `/var/lib/overleaf/data/.token-cipher.json` |
| `TOKEN_CIPHER_PASSWORD` | Existing explicit shared cipher password; takes precedence over the file |
| `TOKEN_CIPHER_LABEL` | Existing shared cipher label, default `OL_CEP-v3` when generating a key or using a password |

The web access variables are operator-level deployment/security controls, not user overrides. The existing proxy blocked-network configuration also applies. Provider-native search is instead a site setting (`providerWebSearchEnabled`). The shared cipher variables are optional. LLM uses the existing provider-aware token encryptor helper, unchanged, with provider `llm`. Its optional `LLM_TOKEN_CIPHER_FILE`, `LLM_TOKEN_CIPHER_PASSWORD` and `LLM_TOKEN_CIPHER_LABEL` take precedence over the corresponding shared variables. An explicit password takes precedence over a file. Encryption failure prevents a save; there is no plaintext fallback. Back up MongoDB and the existing cipher key file (or the explicit cipher password). Ensure all web processes use the same persistent key material.
