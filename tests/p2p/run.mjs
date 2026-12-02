import { execFileSync } from 'node:child_process'
import { mkdirSync, writeFileSync } from 'node:fs'
import { setTimeout as delay } from 'node:timers/promises'

const project = `ergasia-p2p-${process.pid}`
const composeArgs = ['compose', '-p', project, '-f', 'tests/p2p/compose.yml']
const sessions = new Map()
const docker = (...args) => execFileSync('docker', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
const compose = (...args) => docker(...composeArgs, ...args)
const elementKey = 'element-6066-11e4-a52e-4f735466cecf'

function request(peer, method, path, body) {
  const args = ['exec', '-T', peer, 'curl', '-sS', '--max-time', '15', '-X', method, '-H', 'Content-Type: application/json']
  if (body !== undefined) args.push('--data-binary', JSON.stringify(body))
  args.push(`http://127.0.0.1:4444${path}`)
  const result = JSON.parse(compose(...args))
  if (result.value?.error) throw new Error(`${peer}: ${result.value.error}: ${result.value.message}`)
  return result.value
}
function call(peer, method, path, body) {
  return request(peer, method, `/session/${sessions.get(peer)}${path}`, body)
}
async function until(description, fn, timeout = 30000) {
  const end = Date.now() + timeout
  let last
  while (Date.now() < end) {
    try { const value = fn(); if (value) return value } catch (error) { last = error }
    await delay(250)
  }
  throw new Error(`Timeout: ${description}${last ? ` (${last.message})` : ''}`)
}
async function find(peer, using, value) {
  return until(`${peer}: ${value}`, () => call(peer, 'POST', '/element', { using, value })?.[elementKey])
}
async function click(peer, label) {
  return clickElement(peer, 'xpath', `//button[normalize-space(.)='${label}']`)
}
async function clickElement(peer, using, selector) {
  const id = await find(peer, using, selector)
  await until(`${peer}: ${selector} enabled`, () => call(peer, 'GET', `/element/${id}/enabled`))
  call(peer, 'POST', `/element/${id}/click`, {})
}
async function input(peer, label, value) {
  return setInput(peer, 'xpath', `//label[.//span[normalize-space(.)='${label}']]//input`, value)
}
async function setInput(peer, using, selector, value) {
  const id = await find(peer, using, selector)
  // Select the current text so typing fires the input events React uses.
  script(peer, 'arguments[0].focus(); arguments[0].select()', [{ [elementKey]: id }])
  call(peer, 'POST', `/element/${id}/value`, { text: value })
  await until(`${peer}: ${selector} value updated`, () => call(peer, 'GET', `/element/${id}/property/value`) === value)
}
function script(peer, source, args = []) { return call(peer, 'POST', '/execute/sync', { script: source, args }) }
async function text(peer, selector) {
  return until(`${peer}: ${selector}`, () => script(peer, 'return document.querySelector(arguments[0])?.textContent?.trim()', [selector]))
}
async function has(peer, value) {
  await until(`${peer}: text ${value}`, () => script(peer, 'return document.body.innerText.includes(arguments[0])', [value]))
}
async function start(peer) {
  await until(`${peer}: WebDriver`, () => request(peer, 'GET', '/status'))
  const result = request(peer, 'POST', '/session', { capabilities: { alwaysMatch: { 'tauri:options': { application: '/usr/local/bin/ergasia' } } } })
  sessions.set(peer, result.sessionId)
  await has(peer, '工作時間區塊')
}
async function tag(peer, name) {
  await click(peer, '標籤')
  await input(peer, '名稱', name)
  await click(peer, '儲存')
  await until(`${peer}: saved tag ${name}`, () => script(peer, 'return [...document.querySelectorAll(".tag-row")].some(row => row.innerText.includes(arguments[0]))', [name]))
}

async function deleteTag(peer, name) {
  await click(peer, '標籤')
  await clickElement(peer, 'xpath', `//div[contains(concat(' ',normalize-space(@class),' '),' tag-row ')][.//span[normalize-space(.)='${name}']]//button[normalize-space(.)='刪除']`)
  await until(`${peer}: 已刪除 ${name}`, () => !script(peer, 'return [...document.querySelectorAll(".tag-row")].some(row => row.innerText.includes(arguments[0]))', [name]))
}

async function recordBlock(peer, title, segmented = false) {
  await click(peer, '清單')
  await setInput(peer, 'css selector', '[aria-label="追蹤標題"]', title)
  await click(peer, '開始追蹤時間')
  if (segmented) {
    await clickElement(peer, 'css selector', '[aria-label="暫停計時"]')
    await clickElement(peer, 'css selector', '[aria-label="繼續計時"]')
  }
  await click(peer, '停止追蹤')
  await clickElement(peer, 'css selector', '[aria-label="關閉"]')
  await find(peer, 'css selector', `[aria-label="選取 ${title}"]`)
}

function loadSnapshot(peer, store) {
  return call(peer, 'POST', '/execute/async', { args: [store], script: `
    const [store, done] = arguments;
    const request = indexedDB.open('ergasia.local-first');
    request.onerror = () => done({ error: request.error.message });
    request.onsuccess = () => {
      const db = request.result;
      const transaction = db.transaction(store, 'readonly');
      const records = transaction.objectStore(store).getAll();
      transaction.oncomplete = () => { db.close(); done(records.result); };
      transaction.onabort = () => { db.close(); done({ error: transaction.error.message }); };
    };
  ` })
}

function sendWithoutReadingReply(body) {
  compose('exec', '-T', 'peer-b', 'node', '--input-type=module', '-e', `
    import { createHash } from 'node:crypto';
    import { readFileSync } from 'node:fs';
    import { connect } from 'node:tls';
    const data = process.argv[1];
    const { token, fingerprint } = JSON.parse(readFileSync(process.env.HOME + '/.local/share/com.ergasia.desktop/peer/credentials.json'));
    const socket = connect({ host: 'peer-a', port: 39443, rejectUnauthorized: false });
    socket.setTimeout(10000, () => socket.destroy(new Error('等待測試回覆逾時')));
    socket.once('secureConnect', () => {
      const actual = createHash('sha256').update(socket.getPeerCertificate().raw).digest('hex');
      if (actual !== fingerprint) return socket.destroy(new Error('憑證指紋不同'));
      socket.write('POST /peer/v1/sync HTTP/1.1\\r\\nHost: peer-a\\r\\nAuthorization: Bearer ' + token +
        '\\r\\nContent-Type: application/json\\r\\nContent-Length: ' + Buffer.byteLength(data) + '\\r\\n\\r\\n' + data);
    });
    socket.once('data', () => socket.destroy());
  `, JSON.stringify(body))
}

try {
  console.log('建置並啟動雙裝置')
  execFileSync('docker', [...composeArgs, 'build', 'peer-a'], { stdio: 'inherit' })
  compose('up', '-d')
  await start('peer-a')
  await start('peer-b')
  await tag('peer-a', '裝置甲原有標籤')
  await tag('peer-b', '裝置乙原有標籤')
  await click('peer-a', '設定')
  await click('peer-b', '設定')
  await input('peer-a', '監聽位址', '0.0.0.0:39443')
  await click('peer-a', '開啟監聽')
  const fingerprint = await text('peer-a', '[data-peer-fingerprint]')
  const code = await text('peer-a', '[data-peer-code]')
  if (!/^\d{6}$/.test(code)) throw new Error(`配對碼應為六位數：${code}`)
  if (script('peer-b', 'return [...document.querySelectorAll("label")].some(label => label.querySelector("span")?.textContent?.trim() === "憑證指紋")')) throw new Error('連線端不應要求手動輸入憑證指紋')
  const unauthorized = compose('exec', '-T', 'peer-b', 'curl', '-ksS', '-o', '/dev/null', '-w', '%{http_code}',
    '-H', 'Content-Type: application/json', '--data-binary', '{}', 'https://peer-a:39443/peer/v1/sync')
  if (unauthorized !== '403') throw new Error(`未配對請求應回 403，實際為 ${unauthorized}`)
  await input('peer-b', '對方位址', 'invalid address')
  await input('peer-b', '配對碼', code)
  await click('peer-b', '配對並預覽')
  await text('peer-b', '[role=alert]')
  await input('peer-b', '對方位址', 'peer-a:39443')
  await click('peer-b', '配對並預覽')
  await text('peer-b', 'dialog[open]')
  if (!script('peer-b', 'return document.querySelector("dialog[open]")?.getAttribute("aria-modal") === "true"')) throw new Error('憑證確認對話框應標示為 modal')
  await has('peer-b', fingerprint)
  await click('peer-b', '取消')
  await until('取消後關閉確認對話框', () => !script('peer-b', 'return document.querySelector("dialog[open]")'))
  if (await text('peer-a', '[data-peer-code]') !== code || loadSnapshot('peer-a', 'metadata').some((item) => item.key === 'ergasia.peer.state' && item.value?.role)) {
    throw new Error('取消信任後不應消耗配對碼或建立配對狀態')
  }
  await input('peer-b', '配對碼', code === '000000' ? '111111' : '000000')
  await click('peer-b', '配對並預覽')
  await text('peer-b', 'dialog[open]')
  await click('peer-b', '信任並配對')
  await has('peer-b', '配對碼不正確')
  for (let attempt = 0; attempt < 4; attempt++) {
    await click('peer-b', '配對並預覽')
    await text('peer-b', '[role=alert]')
    if (script('peer-b', 'return document.querySelector("dialog[open]") !== null')) throw new Error('已信任的端點重試時不應再次要求確認憑證')
  }
  await has('peer-b', '配對碼已失效')
  await click('peer-a', '顯示配對資訊')
  const renewed = await until('監聽端取得新配對碼', () => {
    const value = script('peer-a', 'return document.querySelector("[data-peer-code]")?.textContent?.trim()')
    return value !== code && /^\d{6}$/.test(value) ? value : undefined
  })
  await input('peer-b', '配對碼', renewed)
  await click('peer-b', '配對並預覽')
  await click('peer-b', '確認合併')
  if (script('peer-b', 'return document.querySelector("dialog[open]") !== null')) throw new Error('已信任的端點重試時不應再次要求確認憑證')
  await until('初次合併後不再顯示配對碼', () => !script('peer-a', 'return document.querySelector("[data-peer-code]")'))
  await click('peer-a', '標籤')
  await has('peer-a', '裝置乙原有標籤')
  await click('peer-b', '標籤')
  await has('peer-b', '裝置甲原有標籤')
  console.log('雙端既有資料配對合併完成')
  await tag('peer-b', '乙端新增')
  await click('peer-b', '設定')
  await click('peer-b', '立即同步')
  await click('peer-a', '標籤')
  await has('peer-a', '乙端新增')
  await tag('peer-a', '甲端新增')
  await click('peer-b', '立即同步')
  await click('peer-b', '標籤')
  await has('peer-b', '甲端新增')

  const container = compose('ps', '-q', 'peer-b')
  docker('network', 'disconnect', `${project}_peers`, container)
  try {
    await tag('peer-b', '乙端離線新增')
    await deleteTag('peer-b', '甲端新增')
  } finally {
    docker('network', 'connect', '--alias', 'peer-b', `${project}_peers`, container)
  }
  await click('peer-b', '設定')
  await click('peer-b', '立即同步')
  await click('peer-a', '標籤')
  await has('peer-a', '乙端離線新增')
  await until('甲端收到刪除', () => !script('peer-a', 'return [...document.querySelectorAll(".tag-row")].some(row => row.innerText.includes(arguments[0]))', ['甲端新增']))
  for (const peer of sessions.keys()) call(peer, 'DELETE', '')
  sessions.clear()
  compose('restart')
  await start('peer-a')
  await start('peer-b')
  await click('peer-a', '標籤')
  await click('peer-b', '標籤')
  await has('peer-a', '乙端離線新增')
  await has('peer-b', '乙端離線新增')
  console.log('雙向同步、離線新增刪除及重啟完成')
  const editTag = async (peer, oldName, newName) => {
    const id = await find(peer, 'xpath', `//button[contains(concat(' ',normalize-space(@class),' '),' tag-main ')][.//span[normalize-space(.)='${oldName}']]`)
    call(peer, 'POST', `/element/${id}/click`, {})
    await input(peer, '名稱', newName)
    await click(peer, '儲存')
    await has(peer, newName)
  }
  const restartedContainer = compose('ps', '-q', 'peer-b')
  docker('network', 'disconnect', `${project}_peers`, restartedContainer)
  try {
    await editTag('peer-a', '裝置甲原有標籤', '甲端衝突版本')
    await editTag('peer-b', '裝置甲原有標籤', '乙端衝突版本')
  } finally {
    docker('network', 'connect', '--alias', 'peer-b', `${project}_peers`, restartedContainer)
  }
  await click('peer-b', '設定')
  await click('peer-b', '立即同步')
  await click('peer-a', '設定')
  await text('peer-a', '[data-peer-conflict]')
  await has('peer-a', '甲端衝突版本')
  await has('peer-a', '乙端衝突版本')
  await text('peer-b', '[data-peer-conflict]')
  await click('peer-a', '標籤')
  await editTag('peer-a', '甲端衝突版本', '甲端再修改')
  await click('peer-a', '設定')
  await click('peer-a', '採用連線端')
  await has('peer-a', '請核對兩邊版本後再選擇')
  await has('peer-a', '甲端再修改')
  await click('peer-a', '採用連線端')
  await click('peer-b', '立即同步')
  await until('乙端收到衝突解決', () => !script('peer-b', 'return document.querySelector("[data-peer-conflict]") !== null'))
  await click('peer-b', '標籤')
  await has('peer-b', '乙端衝突版本')
  await click('peer-a', '標籤')
  await has('peer-a', '乙端衝突版本')
  console.log('監聽端衝突解決完成')

  await recordBlock('peer-a', '甲端兩段計時', true)
  await recordBlock('peer-b', '乙端計時')
  await click('peer-b', '設定')
  await click('peer-b', '立即同步')
  await click('peer-b', '清單')
  await find('peer-b', 'css selector', '[aria-label="選取 甲端兩段計時"]')
  await find('peer-a', 'css selector', '[aria-label="選取 乙端計時"]')
  const timed = loadSnapshot('peer-b', 'workBlocks').find((block) => block.title === '甲端兩段計時')
  if (timed?.segments.length !== 2) throw new Error('乙端應收到兩個實際計時片段')
  await clickElement('peer-a', 'css selector', '[aria-label="選取 甲端兩段計時"]')
  await clickElement('peer-a', 'css selector', '[aria-label="選取 乙端計時"]')
  await click('peer-a', '建立區塊組')
  await click('peer-a', '建立')
  await has('peer-a', '共 2 筆')
  await click('peer-b', '設定')
  await click('peer-b', '立即同步')
  await click('peer-b', '清單')
  await click('peer-b', '區塊組')
  await has('peer-b', '共 2 筆')
  console.log('雙向計時、片段與區塊組整批同步完成')

  const getState = (peer) => loadSnapshot(peer, 'metadata').find((record) => record.key === 'ergasia.peer.state').value
  docker('network', 'disconnect', `${project}_peers`, restartedContainer)
  let pending
  try {
    await tag('peer-b', '回覆遺失重送')
    pending = getState('peer-b')
    call('peer-b', 'DELETE', '')
    sessions.delete('peer-b')
  } finally {
    docker('network', 'connect', '--alias', 'peer-b', `${project}_peers`, restartedContainer)
  }
  const operation = pending.pending.find((item) => item.changes.some((change) => change.after?.name === '回覆遺失重送'))
  if (!operation) throw new Error('找不到待重送的操作')
  sendWithoutReadingReply({
    bootstrapId: pending.bootstrapId, cursor: pending.cursor, operations: [operation],
  })
  const matchingEntries = () => getState('peer-a').journal.filter((entry) => entry.operation?.id === operation.id)
  if (matchingEntries().length !== 1) throw new Error('捨棄回覆前，監聽端應已提交操作')
  await start('peer-b')
  await click('peer-b', '設定')
  await click('peer-b', '立即同步')
  await until('乙端重送後收到回執', () => !getState('peer-b').pending.some((item) => item.id === operation.id))
  if (matchingEntries().length !== 1) throw new Error('遺失回覆後重送，監聽端應僅套用一次')
  console.log('捨棄首次回覆後重送，操作僅套用一次')

  await tag('peer-a', '待刪除的標籤')
  await click('peer-b', '立即同步')
  await click('peer-b', '標籤')
  await has('peer-b', '待刪除的標籤')
  docker('network', 'disconnect', `${project}_peers`, restartedContainer)
  try {
    await deleteTag('peer-b', '待刪除的標籤')
    await click('peer-a', '清單')
    await clickElement('peer-a', 'xpath', "//button[contains(@class, 'link-button') and normalize-space(.)='甲端兩段計時']")
    await clickElement('peer-a', 'css selector', '[aria-label="選擇標籤"]')
    await clickElement('peer-a', 'xpath', "//fieldset[contains(@class, 'tag-picker')]//label[.//span[normalize-space(.)='待刪除的標籤']]//input")
    await click('peer-a', '儲存')
    await until('甲端區塊加上標籤', () => loadSnapshot('peer-a', 'workBlocks')
      .some((block) => block.title === '甲端兩段計時' && block.tags.some((item) => item.name === '待刪除的標籤')))
  } finally {
    docker('network', 'connect', '--alias', 'peer-b', `${project}_peers`, restartedContainer)
  }
  await click('peer-b', '設定')
  await click('peer-b', '立即同步')
  await click('peer-a', '設定')
  await text('peer-a', '[data-peer-conflict]')
  await click('peer-a', '採用連線端')
  await click('peer-b', '立即同步')
  for (const peer of ['peer-a', 'peer-b']) {
    await until(`${peer}: 刪除標籤及其參照`, () =>
      !loadSnapshot(peer, 'tags').some((item) => item.name === '待刪除的標籤') &&
      !loadSnapshot(peer, 'workBlocks').some((item) => item.tags.some((tag) => tag.name === '待刪除的標籤')))
  }
  console.log('刪除衝突解決後，兩端皆清除標籤參照')

  const aContainer = compose('ps', '-q', 'peer-a')
  const aIp = docker('inspect', '-f', `{{with index .NetworkSettings.Networks "${project}_peers"}}{{.IPAddress}}{{end}}`, aContainer)
  if (!/^\d+\.\d+\.\d+\.\d+$/.test(aIp)) throw new Error(`找不到甲端 IPv4：${aIp}`)
  await input('peer-a', '監聽位址', aIp)
  await click('peer-a', '儲存監聽位址')
  await until('同一埠由萬用位址改綁指定 IP', () => script('peer-a', "return document.querySelector('.peer-settings output')?.value") === `${aIp}:39443`)
  await tag('peer-b', '同埠換址後同步')
  await click('peer-b', '設定')
  await click('peer-b', '立即同步')
  await click('peer-a', '標籤')
  await has('peer-a', '同埠換址後同步')
  await click('peer-a', '設定')

  const newAddress = `${aIp}:39444`
  const credentials = () => JSON.parse(compose('exec', '-T', 'peer-b', 'cat', '/home/tester/.local/share/com.ergasia.desktop/peer/credentials.json'))
  const beforeCredentials = credentials()
  await input('peer-a', '監聽位址', newAddress)
  await click('peer-a', '儲存監聽位址')
  await input('peer-b', '對方位址', newAddress)
  await click('peer-b', '儲存對方位址')
  await until('乙端儲存新位址', () => credentials().address === newAddress)
  const afterCredentials = credentials()
  if (!beforeCredentials.token || !beforeCredentials.fingerprint || afterCredentials.token !== beforeCredentials.token || afterCredentials.fingerprint !== beforeCredentials.fingerprint) {
    throw new Error('更改對方位址後應保留原有憑證指紋及權杖')
  }
  await tag('peer-b', '換址後同步')
  await click('peer-b', '設定')
  await click('peer-b', '立即同步')
  await click('peer-a', '標籤')
  await has('peer-a', '換址後同步')

  await click('peer-a', '設定')
  await input('peer-a', '監聽位址', '127.0.0.1:4444')
  await click('peer-a', '儲存監聽位址')
  await text('peer-a', '[role=alert]')
  await tag('peer-b', '綁定失敗後同步')
  await click('peer-b', '設定')
  await click('peer-b', '立即同步')
  await click('peer-a', '標籤')
  await has('peer-a', '綁定失敗後同步')

  for (const peer of sessions.keys()) call(peer, 'DELETE', '')
  sessions.clear()
  // Restart the apps while keeping each container's configured IPv4 address.
  await start('peer-a')
  await start('peer-b')
  for (const peer of ['peer-a', 'peer-b']) {
    await click(peer, '標籤')
    await has(peer, '換址後同步')
    await has(peer, '綁定失敗後同步')
    await click(peer, '設定')
  }
  for (const [peer, label] of [['peer-a', '監聽位址'], ['peer-b', '對方位址']]) {
    await until(`${peer}: 重啟後保留位址`, () => script(peer, `return [...document.querySelectorAll('label')].find(label => label.querySelector('span')?.textContent?.trim() === arguments[0])?.querySelector('input')?.value`, [label]) === newAddress)
  }
  const restartedCredentials = credentials()
  if (restartedCredentials.token !== beforeCredentials.token || restartedCredentials.fingerprint !== beforeCredentials.fingerprint) throw new Error('重啟後應保留原有憑證指紋及權杖')
  await tag('peer-b', '換址重啟後同步')
  await click('peer-b', '設定')
  await click('peer-b', '立即同步')
  await click('peer-a', '標籤')
  await has('peer-a', '換址重啟後同步')
  console.log('配對後換址、失敗保留監聽及重啟同步完成')
} catch (error) {
  mkdirSync('tests/p2p/artifacts', { recursive: true })
  try { writeFileSync('tests/p2p/artifacts/compose.log', compose('logs', '--no-color')) } catch {}
  for (const peer of sessions.keys()) {
    try { writeFileSync(`tests/p2p/artifacts/${peer}.png`, Buffer.from(call(peer, 'GET', '/screenshot'), 'base64')) } catch {}
    try { writeFileSync(`tests/p2p/artifacts/${peer}.html`, call(peer, 'GET', '/source')) } catch {}
  }
  console.error(error)
  process.exitCode = 1
} finally {
  for (const peer of sessions.keys()) {
    try { call(peer, 'DELETE', '') } catch {}
  }
  try { compose('down', '--volumes', '--remove-orphans') } catch (error) { console.error(error); process.exitCode = 1 }
}
