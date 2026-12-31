// Runs inside the web container. Prints {"email","password","id"} as the last stdout line.
import crypto from 'node:crypto'
const webRoot = process.env.OVERLEAF_E2E_WEB_ROOT || '/overleaf/services/web'
const registration = (await import(`${webRoot}/app/src/Features/User/UserRegistrationHandler.mjs`)).default
const email = `cep-browser-${crypto.randomUUID()}@example.invalid`
const password = `A9!${crypto.randomBytes(18).toString('hex')}`
const user = await registration.promises.registerNewUser({
  email, password, first_name: 'Browser', last_name: 'Fixture', analyticsId: crypto.randomUUID(),
})
console.log(JSON.stringify({ email, password, id: String(user._id) }))
process.exit(0)
