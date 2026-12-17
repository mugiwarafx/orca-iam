import { atom, read, set, plugin, Button, Callout, Card, Heading, Input, Row, Stack, Text, Textarea } from 'orca'
import type { ProjectPolicyView } from './protocol'

const opened = atom(false)
const view = atom<ProjectPolicyView | null>(null)
const providers = atom('')
const email = atom('')
const validation = atom<string | null>(null)
const busy = atom(false)
const message = atom<string | null>(null)
let generation = 0
let controller: AbortController | null = null
let saving = false

export function resetProjectEditor(): void {
  generation += 1
  controller?.abort()
  controller = null
  set(opened, false)
  set(view, null)
  set(providers, '')
  set(email, '')
  set(validation, null)
  set(message, null)
  set(busy, false)
}

export function invalidateProjectEditor(): void {
  if (!read(opened)) return
  set(validation, null)
  set(providers, '')
  set(email, '')
  set(view, { state: 'stale' })
  if (!saving) {
    generation += 1
    controller?.abort()
    set(busy, false)
  }
}

async function load(): Promise<void> {
  const current = ++generation
  controller?.abort()
  controller = new AbortController()
  set(busy, true)
  set(validation, null)
  try {
    const result = await plugin.request('iam.policy.read', undefined, { signal: controller.signal })
    if (current !== generation) return
    set(view, result)
    set(providers, result.state === 'ready' ? result.providersJson : '')
  } catch { if (current === generation) set(view, { state: 'unavailable' }) }
  finally { if (current === generation) set(busy, false) }
}

export function openProjectEditor(): void {
  resetProjectEditor()
  set(opened, true)
  void load()
}

async function validate(): Promise<void> {
  const snapshot = read(view)
  if (snapshot?.state !== 'ready' || read(busy)) return
  const current = ++generation
  controller = new AbortController()
  set(busy, true)
  set(validation, null)
  set(message, null)
  try {
    const result = await plugin.request('iam.policy.validate', { version: snapshot.version, providersJson: read(providers) }, { signal: controller.signal })
    if (current !== generation) return
    set(validation, result.state === 'valid' ? result.validationToken : null)
    set(message, result.state === 'valid' ? 'Valid. Review the rule, then save explicitly.'
      : result.state === 'stale' ? 'Project or policy changed. Reopen the editor.' : 'Invalid project policy. Check the providers array.')
  } catch { if (current === generation) set(message, 'Validation unavailable. Try again.') }
  finally { if (current === generation) set(busy, false) }
}

async function save(): Promise<void> {
  const snapshot = read(view)
  const token = read(validation)
  if (snapshot?.state !== 'ready' || !token || read(busy)) return
  const current = ++generation
  controller = new AbortController()
  saving = true
  set(busy, true)
  try {
    const result = await plugin.request('iam.policy.save', {
      version: snapshot.version, providersJson: read(providers), validationToken: token
    }, { signal: controller.signal })
    if (current !== generation) return
    set(validation, null)
    set(message, result.state === 'saved' ? 'Project policy saved. Global mode is unchanged.'
      : result.state === 'stale' ? 'Project or policy changed, or validation expired. Reopen and validate again.'
      : 'Policy was not saved. Reopen and try again.')
    if (result.state === 'saved') await load()
  } catch { if (current === generation) set(message, 'Policy was not saved. Reopen and try again.') }
  finally { saving = false; if (current === generation) set(busy, false) }
}

export function ProjectPolicyEditor() {
  if (!read(opened)) return null
  const snapshot = read(view)
  return <Card>
    <Stack gap="sm">
      <Row justify="between" align="center"><Heading level={2}>Set up policies</Heading><Button variant="ghost" size="sm" onPress={resetProjectEditor}>Close setup</Button></Row>
      {snapshot?.state === 'ready' ? <Stack gap="sm">
        <Text weight="semibold">{snapshot.projectName}</Text>
        <Text muted size="sm">Global mode: {snapshot.mode}. {snapshot.configured ? 'This project has a rule.' : 'No project rule: unrestricted.'}</Text>
        <Textarea label="Project providers JSON" rows={7} maxLength={10_000} value={read(providers)} disabled={read(busy)} onChange={(value) => { set(providers, value); set(validation, null); set(message, null) }} />
        <Input label="Account email for sample (optional)" value={read(email)} disabled={read(busy)} onChange={(value) => set(email, value)} />
        <Button variant="ghost" size="sm" disabled={read(busy)} onPress={() => {
          const account = read(email)
          set(providers, JSON.stringify(['claude', 'codex'].map((provider) => ({ provider, accounts: account ? [{ email: account }] : 'any' })), null, 2))
          set(validation, null)
          set(message, null)
        }}>Fill Claude and Codex sample</Button>
        <Row gap="sm" wrap><Button variant="outline" disabled={read(busy)} onPress={validate}>Validate project policy</Button><Button disabled={read(busy) || !read(validation)} onPress={save}>Save project policy</Button></Row>
      </Stack> : <Text tone="warning">{read(busy) ? 'Reading the current local project…'
        : snapshot?.state === 'invalid-policy' ? 'Global Policy JSON is invalid. Fix it in Settings before editing this project.'
        : 'The project or policy is unavailable or changed. Focus the target local project and reopen setup.'}</Text>}
      {read(message) && <Callout tone="neutral">{read(message)}</Callout>}
      <Text muted size="sm">Providers not listed are denied. An empty providers array [] denies all providers. An absent project rule is unrestricted.</Text>
      <Text muted size="sm">Start in audit mode to review mismatches. Nonempty account allowlists still block covered launches in enforce mode because the launch hook has no trusted identity proof, even when an observation matches.</Text>
      <Text muted size="sm">Global mode and full JSON: Settings → Plugins → select IAM → Settings → Policy JSON. Validate before saving. This editor preserves mode and every other project.</Text>
    </Stack>
  </Card>
}
