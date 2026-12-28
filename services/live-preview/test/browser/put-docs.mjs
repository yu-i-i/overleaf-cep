// Runs inside the web container: node put-docs.mjs <projectId> <userId> <base64 of JSON {path: text}>.
// Creates/overwrites text documents of a disposable test project (before the editor is opened).
const webRoot = process.env.OVERLEAF_E2E_WEB_ROOT || '/overleaf/services/web'
const [projectId, userId, json] = process.argv.slice(2)
const EditorController = (await import(`${webRoot}/app/src/Features/Editor/EditorController.mjs`)).default
for (const [path, text] of Object.entries(JSON.parse(Buffer.from(json, 'base64').toString('utf8')))) {
  await EditorController.promises.upsertDocWithPath(projectId, `/${path}`, text.split('\n'), 'test', userId)
}
console.log('ok')
process.exit(0)
