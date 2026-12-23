import { fetchStream } from '@overleaf/fetch-utils'
import CompileController from '../../../../app/src/Features/Compile/CompileController.mjs'
import CompileManager from '../../../../app/src/Features/Compile/CompileManager.mjs'
import { getOutputFileURL } from '../../../../app/src/Features/Compile/ClsiURLHelpers.mjs'
import Features from '../../../../app/src/infrastructure/Features.mjs'
import { createCompiledPdfInspection, readCompiledContext } from './LLMCompiledPdf.mjs'

export function compiledInspection(req, signal, debug) {
  const context = readCompiledContext(req.body.compileContext)
  if (!context) return undefined
  const projectId = req.params.Project_id
  const userId = CompileController._getUserIdForCompile(req)
  const outputUrl = build => getOutputFileURL(projectId, userId, build.buildId, 'output.pdf', build.clsiServerId)
  return createCompiledPdfInspection(context, {
    signal, debug,
    fetchPdf: (build, signal) => fetchStream(outputUrl(build), { signal }),
    sync: (build, direction, options) => {
      // The existing URL helper validates the build and CLSI server IDs. Never
      // accept arbitrary URLs, user IDs, or project IDs from the request body.
      outputUrl(build)
      return CompileManager.promises.syncTeX(projectId, userId, {
        direction, compileFromClsiCache: Features.hasFeature('saas'),
        validatedOptions: { ...options, editorId: build.editorId, buildId: build.buildId },
        clsiServerId: build.clsiServerId,
      })
    },
  })
}
