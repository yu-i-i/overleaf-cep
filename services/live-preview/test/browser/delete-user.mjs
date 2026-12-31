// Runs inside the web container: node delete-user.mjs <email>. Only deletes cep-browser-*@example.invalid.
const webRoot = process.env.OVERLEAF_E2E_WEB_ROOT || '/overleaf/services/web'
const email = process.argv[2] || ''
if (!/^cep-browser-[0-9a-f-]+@example\.invalid$/.test(email)) { console.error('refusing: bad email'); process.exit(2) }
const UserGetter = (await import(`${webRoot}/app/src/Features/User/UserGetter.mjs`)).default
const userDeleter = (await import(`${webRoot}/app/src/Features/User/UserDeleter.mjs`)).default
const user = await UserGetter.promises.getUserByMainEmail(email, { _id: 1 })
if (!user) { console.log('no such user'); process.exit(0) }
await userDeleter.promises.deleteUser(user._id, { ipAddress: '127.0.0.1', skipEmail: true })
await userDeleter.promises.expireDeletedUser(user._id)
console.log('deleted')
process.exit(0)
