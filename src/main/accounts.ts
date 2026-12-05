/* Accounts : several Claude Code, Codex and Gemini CLI sign-ins on one Mac, each in its own folder (CLAUDE_CONFIG_DIR, CODEX_HOME,
   GEMINI_CLI_HOME, whose .gemini folder holds the sign-in). The system account is the usual ~/.claude, ~/.codex or ~/.gemini. Mira stores no password : each agent signs in itself, in a terminal.
   Extra Claude and Gemini accounts share your plugins, skills, settings and MCP servers with the system account. */
import { app, ipcMain } from 'electron'
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, lstatSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve, sep } from 'node:path'
import { posixShell } from './platform'

export type AgentId = 'claude' | 'codex' | 'gemini'
export const ACCOUNT_AGENTS: readonly AgentId[] = ['claude', 'codex', 'gemini']
export const isAccountAgent = (a: unknown): a is AgentId => ACCOUNT_AGENTS.includes(a as AgentId)
// folders ; 'system' is the usual one. pending : the account just added, used as soon as its sign-in is done
type Stored = Record<AgentId, string[]> & { active: Record<AgentId, string>; pending?: Partial<Record<AgentId, string>> }
export type Account = { id: string; agent: AgentId; dir: string | null; system: boolean; signedIn: boolean; email: string; plan: string; active: boolean }

const H = homedir()
const root = () => join(app.getPath('userData'), 'accounts')
const file = () => join(root(), 'accounts.json')
function load(): Stored {
  try { const s = JSON.parse(readFileSync(file(), 'utf8')); return { claude: s.claude ?? [], codex: s.codex ?? [], gemini: s.gemini ?? [], active: { claude: s.active?.claude ?? 'system', codex: s.active?.codex ?? 'system', gemini: s.active?.gemini ?? 'system' }, pending: s.pending ?? {} } }
  catch { return { claude: [], codex: [], gemini: [], active: { claude: 'system', codex: 'system', gemini: 'system' } } }
}
const save = (s: Stored) => { mkdirSync(root(), { recursive: true }); writeFileSync(file(), JSON.stringify(s, null, 1)) }
const idOf = (dir: string) => createHash('sha256').update(dir).digest('hex').slice(0, 10)
const inRoot = (p: string) => resolve(p).startsWith(root() + sep)

const sh = posixShell()
const run = (cmd: string, env: Record<string, string> = {}) =>
  new Promise<string>((res) => execFile(sh, ['-ilc', cmd], { windowsHide: true, timeout: 10000, env: { ...process.env, ...env } }, (_e, out) => res(String(out ?? ''))))

/* the Keychain entry Claude Code 2.1+ uses for a config folder */
export const claudeKeychainService = (dir: string | null) =>
  dir ? `Claude Code-credentials-${createHash('sha256').update(dir.normalize('NFC')).digest('hex').slice(0, 8)}` : 'Claude Code-credentials'

async function claudeInfo(dir: string | null): Promise<{ signedIn: boolean; email: string; plan: string }> {
  const out = await run('claude auth status --json 2>/dev/null', dir ? { CLAUDE_CONFIG_DIR: dir } : {})
  const j = (() => { try { return JSON.parse(out.slice(out.indexOf('{'))) } catch { return {} } })()
  let plan = ''
  try { plan = JSON.parse(readFileSync(dir ? join(dir, '.claude.json') : join(H, '.claude.json'), 'utf8')).oauthAccount?.planDisplayName ?? '' } catch { /* none */ }
  return { signedIn: !!j.loggedIn, email: j.email ?? '', plan }
}
function codexInfo(dir: string | null): { signedIn: boolean; email: string; plan: string } {
  try {
    const a = JSON.parse(readFileSync(join(dir ?? join(H, '.codex'), 'auth.json'), 'utf8'))
    const t = String(a.tokens?.id_token ?? '').split('.')[1]
    const c = t ? JSON.parse(Buffer.from(t, 'base64url').toString('utf8')) : {}
    const plan = c['https://api.openai.com/auth']?.chatgpt_plan_type ?? ''
    return { signedIn: !!a.tokens?.access_token, email: c.email ?? '', plan: plan ? plan[0].toUpperCase() + plan.slice(1) : '' }
  } catch { return { signedIn: false, email: '', plan: '' } }
}

/* Gemini CLI keeps its Google sign-in in .gemini/oauth_creds.json and the account's e-mail in .gemini/google_accounts.json */
const geminiDir = (dir: string | null) => join(dir ?? H, '.gemini')
function geminiInfo(dir: string | null): { signedIn: boolean; email: string; plan: string } {
  const d = geminiDir(dir)
  let email = ''
  try { email = String(JSON.parse(readFileSync(join(d, 'google_accounts.json'), 'utf8')).active ?? '') } catch { /* none */ }
  // an API key or Vertex AI sign-in has no Google account : it shows as signed in when the settings pick it
  let other = ''
  try { other = String(JSON.parse(readFileSync(join(d, 'settings.json'), 'utf8')).security?.auth?.selectedType ?? '') } catch { /* none */ }
  const signedIn = existsSync(join(d, 'oauth_creds.json')) || (!!other && other !== 'oauth-personal' && !dir)
  return { signedIn, email: signedIn ? email : '', plan: signedIn && !email && other === 'gemini-api-key' ? 'API key' : '' }
}
const info = async (agent: AgentId, dir: string | null) => (agent === 'claude' ? await claudeInfo(dir) : agent === 'codex' ? codexInfo(dir) : geminiInfo(dir))

const quote = (d: string) => `'${d.replace(/'/g, `'\\''`)}'`
// the variables an agent needs to run on the account in this folder ; an extra Gemini account keeps its sign-in in its own folder, never in the shared Keychain
const envFor = (agent: AgentId, dir: string): Record<string, string> =>
  agent === 'claude' ? { CLAUDE_CONFIG_DIR: dir } : agent === 'codex' ? { CODEX_HOME: dir } : { GEMINI_CLI_HOME: dir, GEMINI_FORCE_FILE_STORAGE: 'true' }
const envLine = (agent: AgentId, dir: string) => Object.entries(envFor(agent, dir)).map(([k, v]) => `${k}=${k === 'GEMINI_FORCE_FILE_STORAGE' ? v : quote(v)}`).join(' ')
/* the command, run in a terminal, that signs in to the account in this folder. Gemini CLI has no login command : started with no
   sign-in, it opens the Google sign-in in the browser, then the session can be closed (/quit) */
export const signInCommand = (agent: AgentId, dir: string) =>
  agent === 'claude' ? `${envLine(agent, dir)} claude auth login` : agent === 'codex' ? `${envLine(agent, dir)} codex login` : `${envLine(agent, dir)} gemini`

export async function listAccounts(agent: AgentId): Promise<Account[]> {
  const s = load()
  const dirs: (string | null)[] = [null, ...s[agent]]
  const list = await Promise.all(dirs.map(async (dir) => {
    const id = dir ? idOf(dir) : 'system'
    return { id, agent, dir, system: !dir, ...(await info(agent, dir)), active: s.active[agent] === id }
  }))
  // an account just added becomes the one in use once its sign-in is done : adding an account means using it
  const p = s.pending?.[agent]
  if (p && list.some((a) => a.id === p && a.signedIn)) {
    s.active[agent] = p; delete s.pending![agent]; save(s)
    for (const a of list) a.active = a.id === p
  }
  return list
}

/* the folder of the account in use, or null for the system one */
export function activeDir(agent: AgentId): string | null {
  const s = load(), a = s.active[agent]
  if (a === 'system') return null
  return s[agent].find((d) => idOf(d) === a) ?? null
}
/* what an agent's command needs to run on the chosen account */
export function accountEnv(agent: string): string {
  if (!isAccountAgent(agent)) return ''
  const d = activeDir(agent)
  return d ? `${envLine(agent, d)} ` : ''
}

/* a new account folder, sharing the system account's config ; the sign-in happens in a terminal */
function newAccount(agent: AgentId): string {
  const s = load()
  let n = s[agent].length + 2
  while (existsSync(join(root(), `${agent}-${n}`))) n++
  const dir = join(root(), `${agent}-${n}`)
  mkdirSync(dir, { recursive: true })
  const link = (from: string, name: string) => { if (existsSync(from) && !existsSync(join(dir, name))) try { symlinkSync(from, join(dir, name)) } catch { /* skip */ } }
  if (agent === 'claude') {
    for (const f of ['settings.json', 'plugins', 'skills', 'agents', 'commands', 'CLAUDE.md', 'keybindings.json']) link(join(H, '.claude', f), f)
    // MCP servers live in .claude.json next to the sign-in : only the server list is copied
    try {
      const mcp = JSON.parse(readFileSync(join(H, '.claude.json'), 'utf8')).mcpServers
      if (mcp) writeFileSync(join(dir, '.claude.json'), JSON.stringify({ mcpServers: mcp }, null, 1))
    } catch { /* none */ }
  } else if (agent === 'codex') {
    for (const f of ['config.toml', 'AGENTS.md', 'prompts']) link(join(H, '.codex', f), f)
  } else {
    // Gemini CLI reads <GEMINI_CLI_HOME>/.gemini : settings (MCP servers, the task tools), context, commands and extensions are shared
    mkdirSync(geminiDir(dir), { recursive: true })
    for (const f of ['settings.json', 'GEMINI.md', 'commands', 'extensions', 'skills', 'agents']) link(join(H, '.gemini', f), join('.gemini', f))
  }
  s[agent].push(dir); save(s)
  return dir
}

/* Gemini CLI has no logout command outside a session : its sign-in files are removed, as its own /auth logout does */
function geminiSignOut(dir: string | null): void {
  const d = geminiDir(dir)
  for (const f of ['oauth_creds.json', 'google_accounts.json']) {
    const p = join(d, f)
    try { if (!lstatSync(p).isSymbolicLink()) rmSync(p, { force: true }) } catch { /* none */ }
  }
}

export function registerAccounts(): void {
  ipcMain.handle('accounts:list', (_e, agent: AgentId) => (isAccountAgent(agent) ? listAccounts(agent) : []))
  // returns the command to run in a terminal to sign in
  ipcMain.handle('accounts:add', async (_e, agent: AgentId) => {
    if (!isAccountAgent(agent)) return null
    // a sign-in that was never finished is reused, so unfinished accounts never pile up
    let dir: string | undefined
    for (const d of load()[agent] ?? []) if (!(await info(agent, d)).signedIn) { dir = d; break }
    dir ??= newAccount(agent)
    const s = load(); s.pending = { ...s.pending, [agent]: idOf(dir) }; save(s)
    return { id: idOf(dir), command: signInCommand(agent, dir) }
  })
  ipcMain.handle('accounts:use', (_e, agent: AgentId, id: string) => {
    if (!isAccountAgent(agent)) return false
    const s = load()
    if (id !== 'system' && !s[agent]?.some((d) => idOf(d) === id)) return false
    s.active[agent] = id; save(s); return true
  })
  // sign out ; an extra account's folder is removed with it, the system account stays (only signed out)
  ipcMain.handle('accounts:remove', async (_e, agent: AgentId, id: string) => {
    if (!isAccountAgent(agent)) return false
    const s = load()
    const dir = id === 'system' ? null : s[agent]?.find((d) => idOf(d) === id)
    if (id !== 'system' && !dir) return false
    if (agent === 'gemini') geminiSignOut(dir ?? null)
    else await run(agent === 'claude' ? 'claude auth logout' : 'codex logout', dir ? envFor(agent, dir) : {})
    if (dir && inRoot(dir)) {
      rmSync(dir, { recursive: true, force: true })
      s[agent] = s[agent].filter((d) => d !== dir)
      if (s.active[agent] === id) s.active[agent] = 'system'
      save(s)
    }
    return true
  })
}
