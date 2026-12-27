/**
 * dsh-remote-console — DSH 右侧「远程控制终端」
 *
 * 设计要点（详见 remote_console_design.md）：
 *  - 不新增终端类型：在 `ctx.terminalController.shells()` 的返回列表里追加一个
 *    `dsh-ssh` 包装器，这样右侧栏「新建终端」的 shell 菜单里就多一项。
 *  - 包装器在终端里用键盘菜单选远端，然后执行
 *    `ssh -F <cfg> -M -S <sock> -t <host>`；密码只由 ssh 自己在其提示符里读取。
 *  - 插件包住 `ctx.subprocess.spawnTerminal`，对「包装器的 PTY」做无侵入 tee：
 *    控制器照常收到一个 PassThrough（侧栏渲染不变），插件留一份字节流。
 *  - 同一条字节流既有人敲的命令回显，也有 agent 写入的命令和两边输出（密码因
 *    echo 关闭不在其中），因此落成一份统一 JSONL 日志，agent 用 cursor 增量读。
 *  - agent 的写入直接进同一个 PTY（`handle.write`），窗口里就像人在打字。
 *  - 关终端标签 → 控制器杀进程树；关浏览器 → 最后一个 retain hold 消失后宽限
 *    8 秒（刷新会重连取消）再杀；DSH 崩溃 → PTY master 消失、ssh 自行退出。
 */
import { execFile, spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import {
  appendFileSync,
  chmodSync,
  closeSync,
  createReadStream,
  createWriteStream,
  existsSync,
  fstatSync,
  mkdirSync,
  openSync,
  readSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { createConnection, createServer } from 'node:net';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveDshHome } from '@deepseek-ai/dsh-home-paths';
import { PassThrough } from 'node:stream';
import { defineTool } from '@deepseek-ai/dsh-tools';
import z from '@deepseek-ai/schemastery';

export const name = 'dsh-remote-console';
export const inject = ['subprocess', 'terminalController'];

/**
 * 插件配置（设置页 plugins.row.config 页面编辑的就是它）：
 *  - hosts：每行一个 ssh 配置别名或 user@host[:port]，保存后由宿主侧重新生成侧栏启动器。
 *    放在 volatile 字段里——它只是设置页和宿主之间的一次性文本，不需要进 patch 层。
 *  - maxTransferMB：单文件传输上限。同样必须标 volatile：DSH 的设置写入接口
 *    （SettingsForms.write）只允许写 volatile 字段，非 volatile 路径会被直接拒绝
 *    （`Config field "..." is not volatile`）。0.10.3 漏了这个标记，导致设置页保存整体失败。
 */
export const Config = z.object({
  hosts: z
    .string()
    .default('')
    .volatile()
    .description(
      'One host per line: an ssh-config alias, or user@host[:port]. Lines starting with # are ignored.',
    ),
  // 不加 .min/.max：schemastery 校验失败会让整个插件加载失败，而一个写错的上限不该
  // 挡住终端本身。真正的夹取在 resolveMaxTransferMB() 里做（1–2048 MB）。
  maxTransferMB: z
    .number()
    .default(256)
    .volatile()
    .description(
      'Per-file transfer limit in MB for remote_upload / remote_download (1-2048, default 256; values outside the range are clamped). The PTY fallback without ControlMaster stays capped at 1 MiB.',
    ),
});

const RC_DIR = process.env.DSH_REMOTE_CONSOLE_DIR ?? join(resolveDshHome(), 'remote-console');
const BIN_DIR = join(RC_DIR, 'bin');
const LOG_DIR = join(RC_DIR, 'logs');
const SESS_DIR = join(RC_DIR, 'sessions');
const SOCK_DIR = join(RC_DIR, 'socks');
const AUDIT_DIR = join(RC_DIR, 'audit');
const AUDIT_FILE = join(AUDIT_DIR, 'audit.jsonl');
/** 随包发布的菜单包装器（不往用户数据目录拷贝）。 */
const WRAPPER = fileURLToPath(new URL('../bin/dsh-ssh', import.meta.url));
/** 没有 bash 的平台（Windows）用 Node 版包装器；测试可用 DSH_RC_FORCE_NODE_LAUNCHERS=1 强制。 */
const WRAPPER_MJS = fileURLToPath(new URL('../bin/dsh-ssh.mjs', import.meta.url));
const SSH_CONFIG = process.env.DSH_SSH_CONFIG ?? join(homedir(), '.ssh', 'config');
let sshPrefixCache = null;
/**
 * 通用 ssh 配置前缀：正常情况下直接用系统默认配置；只有当默认配置不可读
 * （例如企业镜像把 /etc/ssh 属主改错导致 "Bad owner or permissions"）才退回
 * `-F ~/.ssh/config`。这样在别的机器上不会平白绕过系统 ssh 配置。
 */
function sshConfigPrefix() {
  // 显式指定了配置文件（DSH_SSH_CONFIG）就一路用它：终端包装器和 exec/传输通道
  // 必须解析到同一台主机、同一套密钥，不能一边用默认配置一边用覆盖配置。
  const override = process.env.DSH_SSH_CONFIG;
  if (typeof override === 'string' && override.length > 0) {
    return Promise.resolve(['-F', override]);
  }
  if (sshPrefixCache !== null) return sshPrefixCache;
  sshPrefixCache = new Promise((resolve) => {
    execFile('ssh', ['-G', 'localhost'], { timeout: 5000 }, (error, _stdout, stderr) => {
      const broken = error !== null && /bad owner or permissions/i.test(String(stderr ?? ''));
      if (!broken) return resolve([]);
      resolve(existsSync(SSH_CONFIG) ? ['-F', SSH_CONFIG] : ['-F', '/dev/null']);
    });
  });
  return sshPrefixCache;
}
const SELFTEST = process.env.DSH_RC_SELFTEST === '1';
const FORCE_SENTINEL = process.env.DSH_RC_FORCE_SENTINEL === '1';
const DEBUG_LOG = join(RC_DIR, 'plugin.log');

const MAX_TEXT_CHARS = 256 * 1024;
const MAX_LOG_BYTES = 8 * 1024 * 1024;
const AUTH_TAIL_CHARS = 2048;
const DEFAULT_TIMEOUT_MS = 30000;
const POLL_MS = 40;
/**
 * Windows ConPTY 会在一次大写入里丢中间帧（issue #26：16 字节分帧，第 2 帧丢失），
 * 所以 Windows 上按 8 字符一片、每片 12ms 喂给终端；这两个值可用环境变量覆盖。
 */
const WIN_WRITE_SLICE = (() => {
  const value = Number(process.env.DSH_RC_WRITE_SLICE);
  return Number.isFinite(value) && value > 0 ? Math.floor(value) : 8;
})();
const WIN_WRITE_GAP_MS = (() => {
  const value = Number(process.env.DSH_RC_WRITE_GAP_MS);
  return Number.isFinite(value) && value >= 0 ? Math.floor(value) : 12;
})();
const chunkedWrites = () => process.platform === 'win32' || process.env.DSH_RC_FORCE_SLOW_WRITE === '1';

/** 按固定长度切片（纯函数，Windows 分片写入和测试共用）。 */
function writeSlices(text, size = WIN_WRITE_SLICE) {
  const slices = [];
  for (let offset = 0; offset < text.length; offset += size) slices.push(text.slice(offset, offset + size));
  return slices;
}
const CLOSE_GRACE_MS = 8000;
/** 终端已经结束时的统一提示：这里的包装器是一次性的，ssh 退出后 console 不复活。 */
const ENDED_NOTE =
  '终端已结束（ssh 退出或窗口关闭），所有 remote_* 工具都会失败；请人工在右侧栏重新打开 SSH 终端并重新登录';
const STATE_KEY = Symbol.for('dsh.remote-console.state');

const ESC = '\x1b';
const BEL = '\x07';
const beginMarker = (nonce) => `${ESC}]1337;DSH;B;${nonce}${BEL}`;
const endMarker = (nonce) => `${ESC}]1337;DSH;E;${nonce}${BEL}`;
const END_RE = (nonce) => new RegExp(`${ESC}\\]1337;DSH;E;${nonce.replace(/[^a-z0-9]/gi, '')};(\\d+)${BEL}`);
const ANSI_RE = new RegExp(
  `${ESC}\\][^${BEL}${ESC}]*(?:${BEL}|${ESC}\\\\)|${ESC}\\[[0-9;?]*[ -/]*[@-~]|${ESC}[@-Z\\\\-_]`,
  'g',
);
const AUTH_RE =
  /(?:password|passphrase|passcode|密码|口令)[^\n\r]{0,60}:\s*$|are you sure you want to continue connecting|permission denied|host key verification failed/i;

function state() {
  if (globalThis[STATE_KEY] === undefined) {
    globalThis[STATE_KEY] = {
      installed: false,
      config: {},
      wrappers: {},
      consoles: new Map(),
      idToPid: new Map(),
      holders: new Map(),
      graceTimers: new Map(),
      // 端口转发子进程：console 结束、remote_close 或插件卸载时统一回收，
      // 避免留下还在监听的 `ssh -N -L` 进程。
      forwards: new Map(),
      forwardSeq: 0,
      log: [],
    };
  }
  return globalThis[STATE_KEY];
}

const S = state();

function debug(line) {
  const entry = `${new Date().toISOString()} ${line}`;
  S.log.push(entry);
  if (S.log.length > 400) S.log.shift();
  try {
    appendFileSync(DEBUG_LOG, `${entry}\n`);
  } catch {
    /* ignore */
  }
}

/**
 * 进程启动时清扫上一进程遗留的 rendezvous / socket 文件。
 * 新进程还没有任何 console，所以这些文件必然是陈旧的（DSH 重启不会执行旧进程的清理）。
 */
/** 设置页里允许的写法：ssh 别名、user@host、host:port、user@host:port（IPv6 用 []）。 */
const CONFIG_HOST_LINE = /^[A-Za-z0-9._@:/[\]-]+$/u;

/** 纯别名（交给 ssh 配置解析）还是直接目标（面板启动器用 --target）。 */
function isDirectTarget(spec) {
  return spec.includes('@') || spec.includes(':');
}

/**
 * 读设置页里的主机列表文本。volatile 字段在 cordis 里可能是 `{ get() }` 形式的引用
 * （schemastery 的 createVolatile），这里同时接受引用与普通字符串。
 */
function configHostsText() {
  const raw = S.config?.hosts;
  if (typeof raw === 'string') return raw;
  if (raw !== null && typeof raw === 'object' && typeof raw.get === 'function') {
    const value = raw.get();
    return typeof value === 'string' ? value : '';
  }
  return '';
}

/** 把设置页的多行文本解析成主机列表：去空行/注释、去重、拒绝非法字符。 */
function configHostLines() {
  const raw = configHostsText();
  const lines = [];
  for (const line of raw.split('\n')) {
    const text = line.trim();
    if (text === '' || text.startsWith('#')) continue;
    if (!CONFIG_HOST_LINE.test(text)) {
      debug(`config host skipped (invalid characters): ${text}`);
      continue;
    }
    if (!lines.includes(text)) lines.push(text);
  }
  return lines;
}

/** 解析 user@host[:port] 写法（同包装器规则：只在恰好一个冒号时拆端口）。 */
function parseHostSpec(spec) {
  const line = String(spec ?? '').trim().replace(/\s+/gu, '');
  if (line.length === 0) throw new Error('BAD_SPEC: 主机写法不能为空');
  if (!CONFIG_HOST_LINE.test(line)) throw new Error(`BAD_SPEC: 主机写法含非法字符：${line}`);
  let user = '';
  let hostport = line;
  const at = line.indexOf('@');
  if (at >= 0) {
    user = line.slice(0, at);
    hostport = line.slice(at + 1);
  }
  let host = hostport;
  let port = '';
  const colons = (hostport.match(/:/gu) ?? []).length;
  if (colons === 1) {
    host = hostport.slice(0, hostport.indexOf(':'));
    port = hostport.slice(hostport.indexOf(':') + 1);
  }
  if (host.length === 0) throw new Error(`BAD_SPEC: 解析不出主机名：${line}`);
  if (port.length > 0 && (!/^\d{1,5}$/u.test(port) || Number(port) < 1 || Number(port) > 65535)) {
    throw new Error(`BAD_SPEC: 端口不合法：${port}（1-65535）`);
  }
  return { host, user, port };
}

function readHostsFile() {
  const entries = [];
  try {
    for (const line of readFileSync(HOSTS_FILE, 'utf8').split('\n')) {
      const fields = line.split('\t');
      const host = fields[0]?.trim();
      if (host === undefined || host.length === 0) continue;
      entries.push({ host, user: fields[1]?.trim() ?? '', port: fields[2]?.trim() ?? '' });
    }
  } catch {
    /* 还没有 hosts.tsv */
  }
  return entries;
}

/**
 * 「用户已经配置过」的别名：设置页 config.hosts + hosts.tsv 里的纯别名。
 * 不能用 discoverHosts()——它把 ssh config 自己的别名也算进来，导入预览会把每个
 * ssh 别名都判成「已存在」，于是「可导入」永远为空（rc1013 P1）。
 */
function configuredHostAliases() {
  const aliases = [];
  for (const entry of readHostsFile()) {
    if (entry.user === '' && entry.port === '') aliases.push(entry.host);
  }
  for (const spec of configHostLines()) {
    if (!isDirectTarget(spec)) aliases.push(spec);
  }
  return aliases;
}

/** 导入预览的唯一入口：已知主机 = 用户已配置的别名，ssh config 里的算候选。 */
function importPreview(configText) {
  return sshConfigCandidates(configuredHostAliases(), configText);
}

function writeHostsFile(entries) {
  mkdirSync(RC_DIR, { recursive: true, mode: 0o700 });
  const body = entries.map((entry) => `${entry.host}\t${entry.user}\t${entry.port}\n`).join('');
  const temp = `${HOSTS_FILE}.tmp-${process.pid}-${Date.now().toString(36)}`;
  writeFileSync(temp, body, { mode: 0o600 });
  renameSync(temp, HOSTS_FILE);
}

/** 读取 ~/.ssh/config、设置页主机列表与 hosts.tsv 里的远端主机（供面板/启动器使用）。 */
/**
 * 解析 ssh config 的 Host 段，给设置页「导入预览」用：每个具体别名带上 ProxyJump / User / Port，
 * 并区分「可导入」「已在列表」「跳过（通配或排除项）」。纯函数，测试直接喂文本。
 */
function parseSshConfigHosts(text) {
  const blocks = [];
  let current = null;
  for (const line of String(text ?? '').split('\n')) {
    const trimmed = line.trim();
    if (trimmed === '' || trimmed.startsWith('#')) continue;
    const hostMatch = /^host\s+(.+)$/iu.exec(trimmed);
    if (hostMatch !== null) {
      current = { patterns: hostMatch[1].trim().split(/\s+/u), options: {} };
      blocks.push(current);
      continue;
    }
    if (current === null) continue;
    const option = /^([A-Za-z]+)\s+(.+)$/u.exec(trimmed);
    if (option !== null) current.options[option[1].toLowerCase()] = option[2].trim();
  }
  return blocks;
}

/** @returns {{host: string, status: 'new'|'existing'|'skipped', reason?: string, proxyJump?: string, user?: string, port?: string}[]} */
function sshConfigCandidates(knownHosts = [], configText = '') {
  const known = new Set(knownHosts.map((host) => String(host)));
  const seen = new Set();
  const candidates = [];
  for (const block of parseSshConfigHosts(configText)) {
    for (const pattern of block.patterns) {
      if (pattern === '' || seen.has(pattern)) continue;
      seen.add(pattern);
      if (pattern.startsWith('!')) {
        candidates.push({ host: pattern, status: 'skipped', reason: '排除项（! 开头）' });
        continue;
      }
      if (/[?*]/u.test(pattern)) {
        candidates.push({ host: pattern, status: 'skipped', reason: '通配符别名，导入后指向不明确' });
        continue;
      }
      if (known.has(pattern)) {
        candidates.push({ host: pattern, status: 'existing', reason: '已在主机列表' });
        continue;
      }
      const entry = { host: pattern, status: 'new' };
      if (typeof block.options.proxyjump === 'string') entry.proxyJump = block.options.proxyjump;
      if (typeof block.options.user === 'string') entry.user = block.options.user;
      if (typeof block.options.port === 'string') entry.port = block.options.port;
      candidates.push(entry);
    }
  }
  return candidates;
}

/**
 * ssh config 里每个具体别名的完整字段，给面板展示跳板链路用。
 * 不读任何密钥文件内容；IdentityFile 的路径本身也不回（面板用不到）。
 */
function sshHostDetails(configText) {
  const details = new Map();
  for (const block of parseSshConfigHosts(configText)) {
    for (const pattern of block.patterns) {
      if (pattern === '' || pattern.startsWith('!') || /[?*]/u.test(pattern)) continue;
      if (details.has(pattern)) continue;
      const options = block.options;
      details.set(pattern, {
        host: pattern,
        hostname: typeof options.hostname === 'string' ? options.hostname : '',
        user: typeof options.user === 'string' ? options.user : '',
        port: typeof options.port === 'string' ? options.port : '',
        proxyJump: typeof options.proxyjump === 'string' ? options.proxyjump : '',
      });
    }
  }
  return details;
}

/** ProxyJump 支持 `user@host:port` 与逗号分隔的链，抽出每个跳板别名。 */
function proxyJumpAliases(value) {
  const text = String(value ?? '').trim();
  if (text === '') return [];
  return text
    .split(',')
    .map((part) => {
      let host = part.trim();
      if (host === '') return '';
      const at = host.lastIndexOf('@');
      if (at >= 0) host = host.slice(at + 1);
      if (host.startsWith('[')) {
        const close = host.indexOf(']');
        return close >= 0 ? host.slice(0, close + 1) : host;
      }
      const colon = host.lastIndexOf(':');
      if (colon > 0 && /^\d+$/u.test(host.slice(colon + 1))) host = host.slice(0, colon);
      return host;
    })
    .filter((part) => part !== '');
}

/**
 * 展开跳板链并做静态校验：目标存在、跳板已定义、无自指、无环。
 * 只校验配置，不建立连接——面板不会替用户发起 ssh，也不碰凭据。
 */
function analyzeJumpChain(alias, details) {
  const map = details instanceof Map ? details : sshHostDetails(String(details ?? ''));
  const root = map.get(alias);
  if (root === undefined) return { ok: false, chain: [], problem: `别名 ${alias} 未在 ssh 配置里定义` };
  const chain = [];
  const seen = new Set([alias]);
  let current = alias;
  for (let guard = 0; guard < 16; guard += 1) {
    const jumps = proxyJumpAliases(map.get(current)?.proxyJump);
    if (jumps.length === 0) return { ok: true, chain };
    for (const jump of jumps) {
      if (seen.has(jump)) return { ok: false, chain: [...chain, jump], problem: `跳板链路成环：${jump} 重复出现` };
      if (!map.has(jump)) return { ok: false, chain: [...chain, jump], problem: `跳板 ${jump} 未在 ssh 配置里定义` };
      seen.add(jump);
      chain.push(jump);
    }
    current = jumps[jumps.length - 1];
  }
  return { ok: false, chain, problem: '跳板链路超过 16 级，疑似配置错误' };
}

/**
 * 面板用的主机元信息：合并 ssh config 的别名（含跳板）与设置页里配置的直连目标。
 * 与 importPreview 的区别：这里是「已经可用的主机」，不做 new/existing 分类。
 */
function panelHostMeta(configText, knownHosts = []) {
  const details = sshHostDetails(configText);
  const hosts = [];
  for (const entry of details.values()) {
    const analysis = analyzeJumpChain(entry.host, details);
    hosts.push({
      host: entry.host,
      user: entry.user,
      port: entry.port,
      hostname: entry.hostname,
      proxyJump: entry.proxyJump,
      jumpChain: analysis.chain,
      jumpOk: analysis.ok,
      ...(analysis.problem === undefined ? {} : { jumpProblem: analysis.problem }),
      source: 'ssh-config',
    });
  }
  for (const spec of knownHosts) {
    if (!isDirectTarget(String(spec))) continue;
    if (hosts.some((entry) => entry.host === String(spec))) continue;
    hosts.push({ host: String(spec), jumpChain: [], jumpOk: true, source: 'config' });
  }
  return hosts;
}

function discoverHosts() {
  const hosts = new Set();
  try {
    const text = readFileSync(SSH_CONFIG, 'utf8');
    for (const line of text.split('\n')) {
      const match = /^\s*Host\s+(.+)$/i.exec(line);
      if (match === null) continue;
      for (const token of match[1].trim().split(/\s+/)) {
        if (token.length === 0 || token.startsWith('!') || /[?*]/.test(token)) continue;
        hosts.add(token);
      }
    }
  } catch {
    /* 没有 ssh config 就没有别名主机 */
  }
  // hosts.tsv 里「user/port 都为空」的才是真别名；带 user/port 的行是登录时记下的直连目标，
  // 由 directTargetSpecs() 还原成 user@host:port（否则面板会多出一个只写 IP 的重复入口）。
  for (const entry of readHostsFile()) {
    if (entry.user !== '' || entry.port !== '') continue;
    hosts.add(entry.host);
  }
  // 设置页里配置的纯别名（user@host:port 这类直连目标由 ensureHostLaunchers 单独生成）
  for (const spec of configHostLines()) {
    if (!isDirectTarget(spec)) hosts.add(spec);
  }
  return [...hosts];
}

/**
 * 启动器需要的直连目标：设置页里配置的 user@host:port，加上 hosts.tsv 里登录时记下的直连行。
 * 两处可能指向同一台机器，按 user/host/port 去重（端口缺省按 22 算），避免面板出现两个入口。
 */
function directTargetSpecs(configLines = configHostLines(), hostsEntries = readHostsFile()) {
  const specs = [];
  const seen = new Set();
  const add = (spec) => {
    let parsed;
    try {
      parsed = parseHostSpec(spec);
    } catch {
      return;
    }
    const key = `${parsed.user}\u0000${parsed.host}\u0000${parsed.port === '' ? '22' : parsed.port}`;
    if (seen.has(key)) return;
    seen.add(key);
    specs.push(spec);
  };
  for (const line of configLines) if (isDirectTarget(line)) add(line);
  for (const entry of hostsEntries) {
    if (entry.user === '' && entry.port === '') continue;
    add(`${entry.user === '' ? '' : `${entry.user}@`}${entry.host}${entry.port === '' ? '' : `:${entry.port}`}`);
  }
  return specs;
}

/** Windows 没有 bash：启动器直接是 `node dsh-ssh.mjs <flag> <spec>`。 */
function useNodeLaunchers() {
  return process.platform === 'win32' || process.env.DSH_RC_FORCE_NODE_LAUNCHERS === '1';
}

/**
 * 启动器必须用真正的 Node 跑 `bin/dsh-ssh.mjs`。
 * DSH Desktop 的 Host 跑在 Electron 里，`process.execPath` 是 App 可执行文件而不是 node——
 * 用它启动等于再拉起一个 App 实例，终端立刻退出（issue #26）。CLI 宿主里它本来就是 node。
 * 顺序：DSH_RC_NODE 覆盖 → execPath 本身就是 node → DSH Desktop 自带的 Node → 兜底 execPath。
 */
function resolveNodeExecutable({ execPath = process.execPath, env = process.env, platform = process.platform, exists = existsSync } = {}) {
  const override = typeof env.DSH_RC_NODE === 'string' ? env.DSH_RC_NODE.trim() : '';
  if (override.length > 0) return override;
  if (/(?:^|[\\/])node(?:\.exe)?$/iu.test(execPath)) return execPath;
  const base = dirname(execPath);
  const nodeName = platform === 'win32' ? 'node.exe' : 'node';
  const candidates = [
    // DSH Desktop：<install>/resources/runtime/primary-runtime/dependencies/node/bin/node[.exe]
    join(base, 'resources', 'runtime', 'primary-runtime', 'dependencies', 'node', 'bin', nodeName),
    // macOS .app：Contents/MacOS/<bin> → Contents/Resources/runtime/...
    join(base, '..', 'Resources', 'runtime', 'primary-runtime', 'dependencies', 'node', 'bin', nodeName),
    join(base, '..', 'resources', 'runtime', 'primary-runtime', 'dependencies', 'node', 'bin', nodeName),
  ];
  for (const candidate of candidates) {
    try {
      if (exists(candidate)) return candidate;
    } catch {
      /* 探测失败就试下一个 */
    }
  }
  return execPath;
}

function nodeLauncher(spec, flag, name) {
  const args =
    flag === '--ask-target'
      ? [WRAPPER_MJS, '--ask-target', '--rc-dir', RC_DIR]
      : [WRAPPER_MJS, flag, spec, '--rc-dir', RC_DIR];
  return { path: resolveNodeExecutable(), name: name ?? `SSH ${spec}`, args };
}

/** 为每个主机生成一个启动器脚本（用参数传 host，避免符号链接被 realpath 解析掉）。 */
function ensureHostLaunchers(hosts, targets = []) {
  const created = [];
  if (useNodeLaunchers()) {
    for (const host of hosts) created.push(nodeLauncher(host, '--host'));
    for (const spec of targets) created.push(nodeLauncher(spec, '--target'));
    return created;
  }
  const live = new Set();
  for (const host of hosts) {
    const safe = host.replace(/[^A-Za-z0-9._-]/g, '_');
    const file = join(BIN_DIR, `dsh-ssh-${safe}`);
    live.add(file);
    const body = `#!/bin/sh\nexec ${JSON.stringify(WRAPPER)} --host ${JSON.stringify(host)} --rc-dir ${JSON.stringify(RC_DIR)} "$@"\n`;
    try {
      let current;
      try {
        current = readFileSync(file, 'utf8');
      } catch {
        current = undefined;
      }
      if (current !== body) {
        writeFileSync(file, body, { mode: 0o755 });
        chmodSync(file, 0o755);
      }
      created.push({ host, path: file, name: `SSH ${host}` });
    } catch (error) {
      debug(`launcher failed for ${host}: ${String(error?.message ?? error)}`);
    }
  }
  // 设置页里的直连目标（user@host:port）：走包装器的 --target，跳过菜单。
  for (const spec of targets) {
    const safe = spec.replace(/[^A-Za-z0-9._-]/g, '_');
    const file = join(BIN_DIR, `dsh-ssh-t-${safe}`);
    live.add(file);
    const body = `#!/bin/sh\nexec ${JSON.stringify(WRAPPER)} --target ${JSON.stringify(spec)} --rc-dir ${JSON.stringify(RC_DIR)} "$@"\n`;
    try {
      let current;
      try {
        current = readFileSync(file, 'utf8');
      } catch {
        current = undefined;
      }
      if (current !== body) {
        writeFileSync(file, body, { mode: 0o755 });
        chmodSync(file, 0o755);
      }
      created.push({ host: spec, path: file, name: `SSH ${spec}` });
    } catch (error) {
      debug(`target launcher failed for ${spec}: ${String(error?.message ?? error)}`);
    }
  }
  // 端口/别名从 ssh config 里删掉后，旧启动器不该继续出现在下拉里。
  try {
    for (const file of readdirSync(BIN_DIR)) {
      if (!file.startsWith('dsh-ssh-')) continue;
      const full = join(BIN_DIR, file);
      if (live.has(full)) continue;
      try {
        rmSync(full, { force: true });
      } catch {
        /* ignore */
      }
    }
  } catch {
    /* ignore */
  }
  return created;
}

/**
 * 「新建会话」启动器：终端一开就问 user@host[:port]，然后直接进 ssh，不显示菜单。
 * 名字带 `SSH ` 前缀，客户端会把它从原生「新建终端」下拉里滤掉。
 */
function ensureNewSessionLauncher() {
  if (useNodeLaunchers()) return nodeLauncher('', '--ask-target', 'SSH 新建会话');
  const file = join(BIN_DIR, 'dsh-ssh-new');
  const body = `#!/bin/sh\nexec ${JSON.stringify(WRAPPER)} --ask-target --rc-dir ${JSON.stringify(RC_DIR)} "$@"\n`;
  try {
    let current;
    try {
      current = readFileSync(file, 'utf8');
    } catch {
      current = undefined;
    }
    if (current !== body) {
      writeFileSync(file, body, { mode: 0o755 });
      chmodSync(file, 0o755);
    }
    return { path: file, name: 'SSH 新建会话' };
  } catch (error) {
    debug(`launcher failed for new-session: ${String(error?.message ?? error)}`);
    return undefined;
  }
}

function sweepStaleFiles() {
  for (const dir of [SESS_DIR, SOCK_DIR]) {
    try {
      for (const file of readdirSync(dir)) {
        try {
          rmSync(join(dir, file), { force: true });
        } catch {
          /* ignore */
        }
      }
    } catch {
      /* ignore */
    }
  }
  // 会话日志在 PTY 结束时删除；新进程启动时还留在磁盘上的，只可能是上一次
  // 进程崩溃/被 kill 的残留（里面可能有用户敲过的命令），启动即清掉。
  try {
    for (const file of readdirSync(LOG_DIR)) {
      if (!file.endsWith('.jsonl') && !/\.jsonl\.\d+$/u.test(file)) continue;
      try {
        rmSync(join(LOG_DIR, file), { force: true });
      } catch {
        /* ignore */
      }
    }
  } catch {
    /* ignore */
  }
  debug('startup sweep done');
}

function ensureDirs() {
  for (const dir of [RC_DIR, BIN_DIR, LOG_DIR, SESS_DIR, SOCK_DIR, AUDIT_DIR]) {
    try {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
    } catch {
      /* ignore */
    }
  }
}

function sanitize(text) {
  const stripped = text.replace(ANSI_RE, '');
  return stripped
    .replace(/\r\n/g, '\n')
    .split('\n')
    .map((line) => {
      const idx = line.lastIndexOf('\r');
      return idx >= 0 ? line.slice(idx + 1) : line;
    })
    .join('\n');
}

/**
 * 定位终端回显的命令并返回应跳过的前缀长度。
 * readline 在重绘时可能插入空格/重复字符（实测 bash 4.2 + 窄终端），
 * 所以按"去掉所有空白后匹配"的方式找，而不是原文匹配。
 */
function echoSkipLength(captured, command) {
  const target = command.replace(/\s+/g, '');
  if (target.length === 0) return 0;
  let normalized = '';
  const positions = [];
  for (let i = 0; i < captured.length; i += 1) {
    const ch = captured[i];
    if (/\s/.test(ch)) continue;
    normalized += ch;
    positions.push(i);
  }
  const at = normalized.indexOf(target);
  if (at < 0) return 0;
  const endIndex = positions[at + target.length - 1] + 1;
  let cursor = endIndex;
  while (cursor < captured.length && captured[cursor] !== '\n') cursor += 1;
  return Math.min(cursor + 1, captured.length);
}

/**
 * 把一条命令准备成写进交互 shell 的形状：
 * - 单行命令原样发送（保持屏幕上可读、和原来一致）；
 * - 多行命令包成 { ... } 复合命令。交互 shell 会逐行执行并以每行结束后的提示符发一个 D 事件，
 *   不包的话 run() 会在第一行结束时就当作整条命令完成（后面的行还没跑），且剩下的行会在后续
 *   命令期间继续产出 D 事件，打乱下一次的归属。
 */
function frameCommandText(command) {
  const body = String(command).replace(/\r\n?/g, '\n').replace(/\n+$/u, '');
  if (body.trim().length === 0) return 'true';
  if (!body.includes('\n')) return body;
  return `{\n${body}\n}`;
}

/**
 * 多行复合命令的回显按帧行数跳过：回显包含 {、命令行（每行前有 PS2 续行提示）和 }。
 * 返回跳过回显后（下一行行首）的位置；找不到开头（例如回显被关掉）返回 0。
 */
function echoSkipBlock(captured, framed) {
  const open = /\{[ \t]*\r?\n/.exec(captured);
  if (open === null) return 0;
  const lines = framed.split('\n').length;
  let cursor = open.index;
  for (let i = 0; i < lines; i += 1) {
    const nl = captured.indexOf('\n', cursor);
    if (nl < 0) return 0;
    cursor = nl + 1;
  }
  return cursor;
}

/**
 * 非 OSC 回退（没有可用的 PROMPT_COMMAND 钩子）时的标记框架：
 * B 标记、命令块、E 标记各占独立一行，尾标记不会再被命令里的 # 注释吞掉，
 * 多行命令也只会在整段结束时打印一次 E。
 */
function inlineFramed(command, nonce) {
  const body = String(command).replace(/\r\n?/g, '\n').replace(/\n+$/u, '');
  const safe = body.trim().length === 0 ? 'true' : body;
  return [
    `printf '\\033]1337;DSH;B;${nonce}\\007'`,
    `{ ${safe}`,
    '}',
    `r=$?; printf '\\033]1337;DSH;E;${nonce};%d\\007' "$r"`,
  ].join('\n');
}

/** 把命令安全地包成单引号字符串，供 __dsh 函数用。 */
function singleQuote(text) {
  return `'${text.replaceAll("'", "'\\''")}'`;
}

/**
 * 写日志前脱敏：Bearer token、sk- 密钥、password/token/secret 赋值。
 * 日志只保留会话期间，但仍然不该把密钥落盘。
 */
const SECRET_PATTERNS = [
  /(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi,
  /\bsk-[A-Za-z0-9_-]{10,}\b/g,
  // 注意不要放 pwd：PWD= 是 shell 里最常见的变量，误脱敏会丢掉正常日志信息。
  /((?:password|passwd|token|secret|api[_-]?key|X-Monitor-Token)\s*[=:]\s*)[^\s'\";]+/gi,
];

function redact(text) {
  let out = text;
  for (const pattern of SECRET_PATTERNS) {
    out = out.replace(pattern, (match, prefix) => (typeof prefix === 'string' ? `${prefix}[REDACTED]` : '[REDACTED]'));
  }
  return out;
}

/* ─────────────── 危险命令守卫（远端命令绕过 DSH 沙箱，单独补一道审批） ─────────────── */

/**
 * 远端的 `remote_run` / `remote_exec` 完全绕过 DSH 的沙箱与审批（它们只是在
 * 用户已经登录的会话里敲字 / 复用 ControlMaster socket），所以这一层补一道
 * 闸门：命中高危模式时通过 `ctx.approval` 让用户当场确认，一次授权只对本次
 * 命令有效；没有审批服务（headless、未挂载 answerer）时 fail closed。
 *
 * `DSH_RC_DANGER_GUARD=off` 可以关闭（自担风险），但命中记录仍会写进会话日志。
 */
const DANGEROUS_PATTERNS = [
  { id: 'rm-recursive-force', risk: 'destructive', label: '递归强制删除', re: /\brm\s+(?:-[A-Za-z]*[rR][A-Za-z]*f[A-Za-z]*|-[A-Za-z]*f[A-Za-z]*[rR][A-Za-z]*|--recursive\b[\s\S]*--force\b|--force\b[\s\S]*--recursive\b)/u },
  { id: 'mkfs', risk: 'destructive', label: '格式化文件系统', re: /\bmkfs(?:\.[A-Za-z0-9]+)?\b/u },
  { id: 'dd-to-device', risk: 'irreversible', label: '直接覆盖磁盘设备', re: /\bdd\b[^\n]*\bof=\/dev\//u },
  { id: 'shutdown-or-reboot', risk: 'session', label: '关机或重启主机', re: /(?:^|[;&|]\s*)(?:sudo\s+)?(?:shutdown|reboot|halt|poweroff)\b/u },
  { id: 'fork-bomb', risk: 'session', label: 'fork 炸弹', re: /:\s*\(\s*\)\s*\{/u },
  { id: 'chmod-777-root', risk: 'irreversible', label: '把 / 改成 777', re: /\bchmod\s+(?:-[A-Za-z]+\s+)*777\s+\/(?:\s|$)/u },
  { id: 'disk-overwrite', risk: 'destructive', label: '重定向覆盖磁盘设备', re: />\s*\/dev\/(?:sd|nvme|hd|vd|xvd)[A-Za-z0-9]/u },
  { id: 'pipe-to-shell', risk: 'irreversible', label: '把下载内容直接交给 shell 执行', re: /\b(?:curl|wget)\b[^\n|]*\|\s*(?:sudo\s+)?(?:ba|z|da|k)?sh\b/u },
  { id: 'destructive-sql', risk: 'destructive', label: '删表或清表', re: /\b(?:DROP\s+(?:TABLE|DATABASE)|TRUNCATE\s+TABLE)\b/iu },
  { id: 'force-push', risk: 'irreversible', label: '强制推送覆盖远端历史', re: /\bgit\s+push\b[^\n]*(?:--force\b|\s-f\b)/u },
  { id: 'delete-home-glob', risk: 'destructive', label: '删除 home 或根目录下的通配内容', re: /\brm\s+[^\n]*\s(?:~\/?\*?|\$HOME\/?\*?|\/\*?|\/\s*$)/u },
];

/** @returns {string[]} 命中的危险模式 id（空数组表示安全）。 */
function dangerousMatches(command) {
  const text = String(command ?? '');
  const hits = [];
  for (const { id, re } of DANGEROUS_PATTERNS) {
    if (re.test(text)) hits.push(id);
  }
  return hits;
}

/**
 * 会结束整个 console 的命令。主机侧包装器是"一次性"的：远端 shell 退出 →
 * `ssh` 退出 → PTY 结束，之后所有 `remote_*` 工具都会失效，必须人工重开终端
 * 并重新输密码。这类命令同样不能悄悄执行，走一次审批让用户决定。
 */
const TERMINATING_PATTERNS = [
  { id: 'shell-exit', risk: 'session', label: '退出远端 shell', re: /(?:^|[;&|]\s*)(?:exit|logout)(?:\s+\d+)?\s*;?\s*$/u },
  { id: 'kill-ssh', risk: 'session', label: '杀掉 ssh 进程', re: /(?:^|[;&|]\s*)(?:sudo\s+)?pkill\s+(?:-[A-Za-z]+\s+)*ssh\b/u },
];

/** @returns {string[]} 命中「会结束终端」模式的 id。 */
function terminatingMatches(command) {
  const text = String(command ?? '');
  const hits = [];
  for (const { id, re } of TERMINATING_PATTERNS) {
    if (re.test(text)) hits.push(id);
  }
  return hits;
}

/** 风险等级的说明文字：审批卡片上要让人一眼知道自己在批准什么。 */
const RISK_TEXT = {
  destructive: '数据会被删除，无法恢复',
  irreversible: '操作不可逆，回滚成本高',
  session: '会影响这台主机或当前会话',
};

/**
 * 命中项带等级与中文说明。危险级别只用于解释「为什么拦住你」，不新增拦截规则：
 * 拦不拦仍由 dangerousMatches / terminatingMatches 决定。
 *
 * @returns {{id: string, risk: 'destructive'|'irreversible'|'session', label: string}[]}
 */
function dangerEntries(command, { includeTerminating = true } = {}) {
  const text = String(command ?? '');
  const entries = [];
  for (const { id, re, risk, label } of DANGEROUS_PATTERNS) {
    if (re.test(text)) entries.push({ id, risk, label });
  }
  if (includeTerminating) {
    for (const { id, re, risk, label } of TERMINATING_PATTERNS) {
      if (re.test(text)) entries.push({ id, risk, label });
    }
  }
  return entries;
}

/** 把命中项拼成一句人能读的话：`递归强制删除（数据会被删除，无法恢复）`。 */
function describeDanger(entries) {
  return entries.map((entry) => `${entry.label}（${RISK_TEXT[entry.risk]}）`).join('；');
}

/**
 * 命中危险模式时向用户要一次授权。用户拒绝、取消、没有 answerer 或没有
 * approval 服务，都抛错阻止执行。
 */
async function gateDangerousCommand(ctx, exec, command, toolName, cover, { checkTerminating = false } = {}) {
  const entries = dangerEntries(command, { includeTerminating: checkTerminating });
  const hits = entries.map((entry) => entry.id);
  if (hits.length === 0) return;
  const terminating = entries.some((entry) => entry.risk === 'session' && TERMINATING_PATTERNS.some((p) => p.id === entry.id));
  const preview = String(command).slice(0, 240);
  const what = describeDanger(entries);
  const reason = terminating
    ? `这条远端命令会结束整个 SSH 终端：${what}。之后所有 remote_* 工具都会失效，需要人工重新登录。命令：${preview}`
    : `远端命令命中 ${String(entries.length)} 项危险操作：${what}。命令：${preview}`;
  await requireApproval(ctx, exec, {
    toolName,
    cover,
    reason,
    hits,
    risk: entries,
    cmd: stripArgs(String(command)),
    bypassEnv: true,
  });
}

/**
 * 统一的一次性审批入口：用户拒绝、取消、部署里没有 approval 服务、或调用没有
 * agent 上下文，全部抛错（fail closed）。批准/拒绝都写进会话日志，事后在
 * remote_log 里能看到「何时、批准了什么」。
 */
async function requireApproval(ctx, exec, { toolName, cover, reason, hits, risk, cmd, bypassEnv = false, kind = 'guard' }) {
  if (cover !== undefined) {
    writeEvent(cover, { t: Date.now(), k: kind, tool: toolName, hits, ...(cmd === undefined ? {} : { cmd }) });
  }
  if (bypassEnv && process.env.DSH_RC_DANGER_GUARD === 'off') {
    audit(cover, { tool: toolName, action: 'approval', outcome: 'bypassed', hits, ...(risk === undefined ? {} : { risk }), reason, cmd });
    debug(`approval bypassed by env, allowing ${toolName} hits=${hits.join(',')}`);
    return;
  }
  const approval = ctx.get('approval');
  if (approval === undefined) {
    audit(cover, { tool: toolName, action: 'approval', outcome: 'unavailable', hits, ...(risk === undefined ? {} : { risk }), reason, cmd });
    throw new Error(`DANGEROUS_BLOCKED: ${reason}。当前部署没有审批服务（ctx.approval），操作未执行。`);
  }
  if (exec?.agent === undefined) {
    audit(cover, { tool: toolName, action: 'approval', outcome: 'no-agent', hits, ...(risk === undefined ? {} : { risk }), reason, cmd });
    throw new Error(`DANGEROUS_BLOCKED: ${reason}。此次调用没有 agent 上下文，无法请求审批，操作未执行。`);
  }
  const outcome = await approval.request({
    agent: exec.agent,
    toolName,
    ...(exec.callId === undefined ? {} : { callId: exec.callId }),
    reason,
    ...(exec.signal === undefined ? {} : { signal: exec.signal }),
  });
  audit(cover, {
    tool: toolName,
    action: 'approval',
    outcome,
    hits,
    ...(risk === undefined ? {} : { risk }),
    reason,
    cmd,
  });
  if (outcome !== 'allowed-once') {
    throw new Error(`DANGEROUS_REJECTED: 用户未批准（${outcome}），操作未执行。`);
  }
  if (cover !== undefined) {
    writeEvent(cover, { t: Date.now(), k: `${kind}-approved`, tool: toolName, hits });
  }
}

/** 文件工具写入敏感路径（~/.ssh、/etc、sudoers…）时补一道审批。 */
async function gateSensitiveWrite(ctx, exec, cover, toolName, remotePath) {
  const hits = sensitiveWriteMatches(remotePath);
  if (hits.length === 0) return;
  const reason = `这条写入会改到敏感路径（${hits.join(', ')}）：${remotePath}。可能改变登录方式或系统配置，请确认。`;
  await requireApproval(ctx, exec, {
    toolName,
    cover,
    reason,
    hits,
    cmd: `write ${remotePath}`,
    kind: 'write-guard',
  });
}

function shortId(host, pid) {
  const safe = (host ?? 'local').replace(/[^A-Za-z0-9._-]/g, '_');
  return `${safe}.${pid}`;
}

function logFileFor(console) {
  return console.logPath;
}

function rotateLog(file) {
  try {
    if (statSync(file).size < MAX_LOG_BYTES) return;
    renameSync(`${file}.2`, `${file}.3`);
  } catch {
    /* ignore */
  }
  try {
    renameSync(`${file}.1`, `${file}.2`);
  } catch {
    /* ignore */
  }
  try {
    renameSync(file, `${file}.1`);
  } catch {
    /* ignore */
  }
}

function writeEvent(console, event) {
  if (typeof event.s === 'string') event = { ...event, s: redact(event.s) };
  if (typeof event.cmd === 'string') event = { ...event, cmd: redact(event.cmd) };
  const line = `${JSON.stringify(event)}\n`;
  console.events.push(line);
  if (console.events.length > 2000) console.events.shift();
  try {
    const file = logFileFor(console);
    appendFileSync(file, line);
    if (console.logModeFixed !== true) {
      try {
        chmodSync(file, 0o600);
      } catch {
        /* ignore */
      }
      console.logModeFixed = true;
    }
    console.logWritesSinceRotate = (console.logWritesSinceRotate ?? 0) + 1;
    if (console.logWritesSinceRotate % 200 === 0) rotateLog(file);
  } catch {
    /* degrade to memory only */
  }
}

function stripArgs(text) {
  return text.length > 4000 ? `${text.slice(0, 4000)}…[truncated]` : text;
}

/* ───────────────────────── 审计日志（跨会话保留） ───────────────────────── */

/**
 * 两条日志是分开的：
 *  - logs/：现场回放，含屏幕输出和人敲的字，PTY 结束即删；
 *  - audit/：agent 做过什么（命令、审批、传输、转发、连接起止），不含屏幕内容，
 *    跨会话保留，用来事后核对「agent 在这台机器上干了什么」。
 * 命令文本沿用同一套脱敏规则；文件 0600、目录 0700。
 * DSH_RC_AUDIT=off 可以关闭写审计（读/导出仍然可用，导出的是已有内容）。
 */
const AUDIT_MAX_BYTES = 8 * 1024 * 1024;
const AUDIT_KEEP_FILES = 5;
let auditWrites = 0;

const auditOff = () => process.env.DSH_RC_AUDIT === 'off';
const auditLimit = () => {
  const raw = Number(process.env.DSH_RC_AUDIT_MAX_BYTES);
  return Number.isFinite(raw) && raw > 1024 ? Math.floor(raw) : AUDIT_MAX_BYTES;
};

/** 从旧到新的审计文件列表（audit.jsonl.4 … audit.jsonl.1，最后是当前文件）。 */
function auditFiles() {
  const files = [];
  for (let index = AUDIT_KEEP_FILES - 1; index >= 1; index -= 1) {
    const file = `${AUDIT_FILE}.${index}`;
    if (existsSync(file)) files.push(file);
  }
  files.push(AUDIT_FILE);
  return files;
}

/**
 * 审计文件指纹。面板每 15 秒读一次状态，每次全量 JSON.parse 最多 5×8 MB 会把主线程钉住；
 * 审计是 append-only（外加整文件轮转），所以 size + mtimeMs 一变就说明内容变了。
 */
function auditFingerprint() {
  return auditFiles()
    .map((file) => {
      try {
        const stat = statSync(file);
        return `${basename(file)}:${String(stat.size)}:${String(stat.mtimeMs)}`;
      } catch {
        return `${basename(file)}:missing`;
      }
    })
    .join('|');
}

// 全量解析结果按文件指纹缓存；since/session 的过滤每次现做，因此不同调用方共享同一份缓存。
let auditRecordCache = { fingerprint: '', records: [] };

/** 清空解析缓存（测试用；审计滚动/删除后也可显式失效）。 */
function invalidateAuditRecordCache() {
  auditRecordCache = { fingerprint: '', records: [] };
}

/**
 * 读审计记录（旧到新）。`since` 是毫秒时间戳；`session` 只留某个会话。
 * 解析失败的行直接跳过：审计文件可能被外部追加剪切，一行坏数据不该让整次读取失败。
 */
function loadAuditRecords({ since = 0, session } = {}) {
  const fingerprint = auditFingerprint();
  if (auditRecordCache.fingerprint !== fingerprint) {
    const records = [];
    for (const file of auditFiles()) {
      let text = '';
      try {
        text = readFileSync(file, 'utf8');
      } catch {
        continue;
      }
      for (const line of text.split('\n')) {
        if (line === '') continue;
        let record;
        try {
          record = JSON.parse(line);
        } catch {
          continue;
        }
        if (Number.isFinite(record?.t)) records.push(record);
      }
    }
    auditRecordCache = { fingerprint, records };
  }
  return auditRecordCache.records.filter((record) => {
    if (record.t < since) return false;
    if (session !== undefined && record.session !== session) return false;
    return true;
  });
}

const COMMAND_TOOLS = new Set(['remote_run', 'remote_exec']);

/**
 * 把审计记录按会话聚合成时间线。纯函数：输入记录、输出结构，便于测试。
 * 只统计「做了什么」，不还原屏幕内容与用户手敲的文本。
 */
function summarizeTimeline(records, { limit = 10 } = {}) {
  const groups = new Map();
  for (const record of records) {
    const key = typeof record.session === 'string' && record.session.length > 0
      ? record.session
      : `pid-${String(record.pid ?? '?')}`;
    let group = groups.get(key);
    if (group === undefined) {
      group = { session: key, pid: record.pid, startedAt: record.t, endedAt: record.t, commands: 0, failed: 0, transfers: 0, forwards: 0, approvals: 0, last: undefined };
      groups.set(key, group);
    }
    group.startedAt = Math.min(group.startedAt, record.t);
    group.endedAt = Math.max(group.endedAt, record.t);
    const tool = record.tool;
    if (tool === 'session') continue;
    if (COMMAND_TOOLS.has(tool)) {
      group.commands += 1;
      if (typeof record.exit === 'number' && record.exit !== 0) group.failed += 1;
      group.last = `${tool} exit ${String(record.exit ?? '?')}${typeof record.cmd === 'string' && record.cmd.length > 0 ? `：${record.cmd.slice(0, 80)}` : ''}`;
    } else if (tool === 'remote_forward' && record.action === 'forward-start') {
      group.forwards += 1;
    } else if (typeof tool === 'string' && tool.startsWith('remote_') && /upload|download|write_file|read_file/u.test(tool)) {
      group.transfers += 1;
    } else if (record.action === 'approval') {
      group.approvals += 1;
    }
  }
  return [...groups.values()].sort((left, right) => right.endedAt - left.endedAt).slice(0, Math.max(1, limit));
}

/* ─────────────── 面板状态路由（只读，给侧栏面板用） ─────────────── */

/**
 * 客户端读宿主数据没有 Typert 通道（需要构建期生成的 descriptor），所以借
 * `ctx.webServer` 注册一个同源只读路由：面板 fetch 它拿终端/隧道/审计摘要。
 * 只回状态计数与非敏感字段，不回命令原文、不回屏幕内容。
 */
const STATUS_ROUTE = '/plugins/dsh-remote-console/state.json';
const FILES_ROUTE = '/plugins/dsh-remote-console/files.json';
const FILES_DOWNLOAD_ROUTE = '/plugins/dsh-remote-console/files/download';
const FILES_UPLOAD_ROUTE = '/plugins/dsh-remote-console/files/upload';
const FILES_DELETE_ROUTE = '/plugins/dsh-remote-console/files/delete';
const FILES_READ_ROUTE = '/plugins/dsh-remote-console/files/read';
const FILES_HOME_ROUTE = '/plugins/dsh-remote-console/files/home';
const FILES_SSH_CONFIG_ROUTE = '/plugins/dsh-remote-console/ssh-config.json';
const HOSTS_META_ROUTE = '/plugins/dsh-remote-console/hosts-meta.json';

// 编辑器一次只读这么多：再大就不适合放在侧栏里改
const EDIT_LIMIT_BYTES = 256 * 1024;

/**
 * 面板写操作的 CSRF 令牌：进程启动时随机生成，只通过同源 state.json 下发给页面。
 * 跨站页面读不到 state.json（同源策略 + 我们自己的 Origin 校验），所以拿不到令牌，
 * 也就发不出写请求。写路由还要求 POST + 指定 content-type。
 */
const PANEL_TOKEN = randomBytes(16).toString('hex');
const UPLOAD_LIMIT_BYTES = 32 * 1024 * 1024;

/** 远端文件路径校验：必须绝对路径、不含 NUL、不含 .. 段。返回错误文本或 null。 */
function validateRemoteFilePath(value) {
  if (typeof value !== 'string' || value.length === 0) return 'path is empty';
  if (value.length > 4096) return 'path is too long';
  if (!value.startsWith('/')) return 'path must be absolute';
  if (value.includes('\0')) return 'path contains NUL';
  if (value.split('/').some((part) => part === '..')) return 'path must not contain ..';
  return null;
}

/** 写操作的安全闸：同源 + 令牌 + POST。 */
function writeAllowed(req, headers) {
  if (req.method !== 'POST') return 'method';
  if (!sameOriginRequest(req)) return 'origin';
  const token = req.headers['x-dsh-rc-token'];
  if (typeof token !== 'string' || token !== PANEL_TOKEN) return 'token';
  const type = req.headers['content-type'];
  if (typeof type !== 'string' || !/^application\/octet-stream\b/iu.test(type)) return 'content-type';
  return null;
}

/** 敏感路径不给写：HTTP 路由没有审批服务，宁可拒绝也不能悄悄改 ssh 配置。 */
const SENSITIVE_WRITE_PREFIXES = ['/etc/', '/root/', '/var/lib/', '/boot/', '/usr/'];
function isSensitiveRemotePath(value, homeDir) {
  if (SENSITIVE_WRITE_PREFIXES.some((prefix) => value.startsWith(prefix))) return true;
  const home = typeof homeDir === 'string' && homeDir.length > 0 ? homeDir : '/root';
  return ['/.ssh/', '/.bashrc', '/.bash_profile', '/.zshrc', '/.profile', '/.config/'].some((suffix) =>
    value.startsWith(`${home}${suffix}`),
  );
}

/** 读请求体，超过上限直接中止。 */
function readRequestBody(req, limit) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let settled = false;
    req.on('data', (chunk) => {
      if (settled) return; // 超限后继续丢弃，不再积累；让 413 有机会回到浏览器
      size += chunk.length;
      if (size > limit) {
        settled = true;
        reject(new Error('TOO_LARGE'));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (!settled) resolve(Buffer.concat(chunks));
    });
    req.on('error', (error) => {
      if (!settled) reject(error);
    });
  });
}

/**
 * 列目录：只用 POSIX shell + cd/ls 不行（ls 格式随 locale 变），这里自己 for 循环输出
 * 制表符分隔的类型/大小/名字，解析稳定。目录返回 d，普通文件 f，其他 o。
 */
function fileListScript(dir) {
  return [
    `cd ${singleQuote(dir)} 2>/dev/null || { echo "__ERROR__"; exit 3; }`,
    'printf "dir=%s\\n" "$PWD"',
    'for f in .[!.]* *; do',
    '  [ -e "$f" ] || continue',
    '  if [ -d "$f" ]; then printf "d\\t0\\t%s\\n" "$f";',
    '  elif [ -f "$f" ]; then printf "f\\t%s\\t%s\\n" "$(wc -c < "$f" 2>/dev/null || echo 0)" "$f";',
    '  else printf "o\\t0\\t%s\\n" "$f"; fi',
    'done',
  ].join('\n');
}

/** 解析 fileListScript 的输出；目录在前，同类按名字排序。 */
function parseFileListing(stdout) {
  let dir = '';
  const entries = [];
  for (const line of String(stdout ?? '').split('\n')) {
    if (line === '') continue;
    if (line.startsWith('dir=')) {
      dir = line.slice(4);
      continue;
    }
    const tabs = line.split('\t');
    if (tabs.length < 3) continue;
    const [type, size, ...rest] = tabs;
    const name = rest.join('\t');
    if (name === '' || (type !== 'd' && type !== 'f' && type !== 'o')) continue;
    entries.push({ name, type: type === 'd' ? 'dir' : type === 'f' ? 'file' : 'other', size: Number(size) || 0 });
  }
  entries.sort((left, right) => {
    if (left.type !== right.type) return left.type === 'dir' ? -1 : 1;
    return left.name.localeCompare(right.name);
  });
  return { dir, entries };
}

/**
 * 纯函数：把终端、隧道、审计记录压成一个面板能直接展示的小对象。
 * 24 小时窗口用传入的 now 计算，测试不用 mock 时间。
 */
function summarizeStatus({ consoles = [], tunnels = [], records = [], now = Date.now() } = {}) {
  const windowStart = now - 24 * 60 * 60 * 1000;
  const recent = records.filter((record) => Number.isFinite(record?.t) && record.t >= windowStart);
  const commands = recent.filter((record) => COMMAND_TOOLS.has(record.tool));
  return {
    consoles: consoles.length,
    consoleList: consoles.map((cover) => ({
      pid: String(cover.pid),
      host: typeof cover.host === 'string' && cover.host.length > 0 ? cover.host : null,
      user: typeof cover.user === 'string' && cover.user.length > 0 ? cover.user : null,
      ...(typeof cover.port === 'string' && cover.port.length > 0 ? { port: cover.port } : {}),
      session: typeof cover.sessionId === 'string' ? cover.sessionId : null,
    })),
    tunnels: tunnels.map((tunnel) => ({
      id: tunnel.id,
      kind: tunnel.kind ?? 'L',
      listen: tunnel.listenPort,
      ...(tunnel.kind === 'R'
        ? { target: `${tunnel.localHost ?? '127.0.0.1'}:${tunnel.localPort}` }
        : { target: `${tunnel.remoteHost ?? ''}:${tunnel.remotePort ?? ''}` }),
    })),
    audit: {
      sessions: summarizeTimeline(records, { limit: 50 }).length,
      commands24h: commands.length,
      failures24h: commands.filter((record) => typeof record.exit === 'number' && record.exit !== 0).length,
      // 回放用的会话摘要：只有窗口与计数，没有命令原文与屏幕内容
      recent: summarizeTimeline(records, { limit: 8 }).map((group) => ({
        session: group.session,
        startedAt: group.startedAt,
        endedAt: group.endedAt,
        commands: group.commands,
        failed: group.failed,
        transfers: group.transfers,
        forwards: group.forwards,
        approvals: group.approvals,
      })),
    },
  };
}

/** 当前进程的真实快照；路由直接序列化它。 */
function statusSnapshot() {
  return {
    ...summarizeStatus({
      consoles: [...S.consoles.values()].filter((cover) => !cover.ended),
    tunnels: [...S.forwards.values()],
      records: loadAuditRecords({}),
      now: Date.now(),
    }),
    token: PANEL_TOKEN,
  };
}

/** 只允许同源或本机直接访问：浏览器带 Origin 时必须和 Host 对得上。 */
function sameOriginRequest(req) {
  const origin = req?.headers?.origin;
  if (typeof origin !== 'string' || origin.length === 0) return true;
  const host = req?.headers?.host;
  if (typeof host !== 'string' || host.length === 0) return false;
  return origin === `http://${host}` || origin === `https://${host}`;
}

// HMR 会载入新的模块实例，模块级变量不足以记住旧路由；WeakMap 挂在 globalThis 上，
// 以 webServer 实例为键，只替换同一实例的路由，不影响测试或其它 webServer。
const PANEL_ROUTE_REGISTRY = Symbol.for('dsh-remote-console.panel-route-registry');

/** 注册只读状态路由；没有 webServer 服务（headless/TUI）时安静跳过。 */
function applyPanelRoutes(ctx) {
  let webServer;
  try {
    webServer = ctx.get('webServer');
  } catch {
    webServer = undefined;
  }
  if (webServer === undefined || typeof webServer.register !== 'function') return () => {};
  const registry = globalThis[PANEL_ROUTE_REGISTRY] ?? new WeakMap();
  globalThis[PANEL_ROUTE_REGISTRY] = registry;
  // 插件管理器的热更新不一定调用旧 apply 的 dispose；先主动撤下同一实例的旧路由。
  const previous = registry.get(webServer);
  if (typeof previous === 'function') previous();
  const disposers = [];
  const handler = (req, res) => {
    if (req.method !== 'GET') {
      res.statusCode = 405;
      res.end();
      return;
    }
    if (!sameOriginRequest(req)) {
      res.statusCode = 403;
      res.end('forbidden');
      return;
    }
    let body;
    try {
      body = JSON.stringify(statusSnapshot());
    } catch (error) {
      res.statusCode = 500;
      res.end(String(error?.message ?? error));
      return;
    }
    res.statusCode = 200;
    res.setHeader('content-type', 'application/json; charset=utf-8');
    res.setHeader('cache-control', 'no-store');
    res.end(body);
  };

  /**
   * 只读列目录。只对「活着的终端」生效，路径必须是绝对路径且不含 NUL；
   * 走同一条已认证连接，不新建连接、不存凭据。写操作（上传/删除）不在本路由范围。
   */
  const fileHandler = (req, res) => {
    void (async () => {
      if (req.method !== 'GET') {
        res.statusCode = 405;
        res.end();
        return;
      }
      if (!sameOriginRequest(req)) {
        res.statusCode = 403;
        res.end('forbidden');
        return;
      }
      let url;
      try {
        url = new URL(req.url ?? '/', 'http://127.0.0.1');
      } catch {
        res.statusCode = 400;
        res.end('bad url');
        return;
      }
      const pid = url.searchParams.get('pid') ?? '';
      const dir = url.searchParams.get('path') ?? '';
      const cover = S.consoles.get(pid);
      if (cover === undefined || cover.ended) {
        res.statusCode = 404;
        res.end('console not found');
        return;
      }
      if (cover.socket === undefined || cover.socket.length === 0) {
        res.statusCode = 409;
        res.end('console has no control socket');
        return;
      }
      const pathProblem = validateRemoteFilePath(dir);
      if (pathProblem !== null) {
        res.statusCode = 400;
        res.end(pathProblem);
        return;
      }
      let parsed;
      try {
        // 只允许列目录：不跟随用户输入的任意命令
        const result = await execOverSocket(cover, fileListScript(dir), { timeoutMs: 15000 });
        if (String(result?.stdout ?? '').includes('__ERROR__')) {
          res.statusCode = 404;
          res.end('directory not found');
          return;
        }
        parsed = parseFileListing(result?.stdout);
      } catch (error) {
        res.statusCode = 502;
        res.end(String(error?.message ?? error));
        return;
      }
      res.statusCode = 200;
      res.setHeader('content-type', 'application/json; charset=utf-8');
      res.setHeader('cache-control', 'no-store');
      res.end(JSON.stringify({ path: parsed.dir === '' ? dir : parsed.dir, entries: parsed.entries }));
    })();
  };

  const lookupConsole = (pid) => {
    const cover = S.consoles.get(pid);
    if (cover === undefined || cover.ended) return undefined;
    if (cover.socket === undefined || cover.socket.length === 0) return undefined;
    return cover;
  };

  const parsePanelUrl = (req) => {
    try {
      return new URL(req.url ?? '/', 'http://127.0.0.1');
    } catch {
      return undefined;
    }
  };

  /** 下载：直接把远端文件流给浏览器；用已认证连接，不落临时文件。 */
  const downloadHandler = (req, res) => {
    void (async () => {
      if (req.method !== 'GET') {
        res.statusCode = 405;
        res.end();
        return;
      }
      if (!sameOriginRequest(req)) {
        res.statusCode = 403;
        res.end('forbidden');
        return;
      }
      const url = parsePanelUrl(req);
      if (url === undefined) {
        res.statusCode = 400;
        res.end('bad url');
        return;
      }
      const cover = lookupConsole(url.searchParams.get('pid') ?? '');
      if (cover === undefined) {
        res.statusCode = 404;
        res.end('console not found');
        return;
      }
      const filePath = url.searchParams.get('path') ?? '';
      const problem = validateRemoteFilePath(filePath);
      if (problem !== null) {
        res.statusCode = 400;
        res.end(problem);
        return;
      }
      try {
        const prefix = await sshConfigPrefix();
        const child = spawn('ssh', [...sshSocketArgv(prefix, cover, []), `cat ${singleQuote(filePath)}`]);
        let stderr = '';
        let started = false;
        child.stderr.on('data', (chunk) => {
          if (stderr.length < 4000) stderr += chunk.toString('utf8');
        });
        child.stdout.once('data', () => {
          started = true;
          res.statusCode = 200;
          res.setHeader('content-type', 'application/octet-stream');
          res.setHeader('content-disposition', `attachment; filename*=UTF-8''${encodeURIComponent(basename(filePath))}`);
          res.setHeader('cache-control', 'no-store');
        });
        child.stdout.pipe(res);
        child.once('error', () => {
          if (!started) {
            res.statusCode = 502;
            res.end('spawn failed');
          }
        });
        child.once('close', (code) => {
          if (started) {
            res.end();
            return;
          }
          res.statusCode = code === 1 ? 404 : 502;
          res.end(code === 1 ? 'not found' : stderr.slice(0, 400) || 'read failed');
        });
      } catch (error) {
        res.statusCode = 500;
        res.end(String(error?.message ?? error));
      }
    })();
  };

  const remoteHome = async (cover) => {
    try {
      const result = await execOverSocket(cover, 'printf %s "$HOME"', { timeoutMs: 8000 });
      return String(result?.stdout ?? '').trim();
    } catch {
      return '';
    }
  };

  /** 远端 home：文件树从这里开始，不猜 /home/<user>（macOS、NAS 并不一样）。 */
  const homeHandler = (req, res) => {
    void (async () => {
      if (req.method !== 'GET') {
        res.statusCode = 405;
        res.end();
        return;
      }
      if (!sameOriginRequest(req)) {
        res.statusCode = 403;
        res.end('forbidden');
        return;
      }
      const url = parsePanelUrl(req);
      const cover = url === undefined ? undefined : lookupConsole(url.searchParams.get('pid') ?? '');
      if (cover === undefined) {
        res.statusCode = 404;
        res.end('console not found');
        return;
      }
      const home = await remoteHome(cover);
      if (validateRemoteFilePath(home) !== null) {
        res.statusCode = 502;
        res.end('remote home unavailable');
        return;
      }
      res.statusCode = 200;
      res.setHeader('content-type', 'application/json; charset=utf-8');
      res.setHeader('cache-control', 'no-store');
      res.end(JSON.stringify({ path: home }));
    })();
  };

  /** 上传：body 落临时文件后走与 remote_upload 相同的通道，避免在命令里塞 base64。 */
  const uploadHandler = (req, res) => {
    void (async () => {
      const denied = writeAllowed(req);
      if (denied !== null) {
        res.statusCode = denied === 'method' ? 405 : 403;
        res.end(denied);
        return;
      }
      const url = parsePanelUrl(req);
      if (url === undefined) {
        res.statusCode = 400;
        res.end('bad url');
        return;
      }
      const cover = lookupConsole(url.searchParams.get('pid') ?? '');
      if (cover === undefined) {
        res.statusCode = 404;
        res.end('console not found');
        return;
      }
      const filePath = url.searchParams.get('path') ?? '';
      const problem = validateRemoteFilePath(filePath);
      if (problem !== null) {
        res.statusCode = 400;
        res.end(problem);
        return;
      }
      if (isSensitiveRemotePath(filePath, await remoteHome(cover))) {
        res.statusCode = 403;
        res.end('sensitive path: 面板不写 ssh 配置、/etc 等位置，请用 remote_upload（会走审批）');
        return;
      }
      let body;
      try {
        body = await readRequestBody(req, UPLOAD_LIMIT_BYTES);
      } catch (error) {
        const tooLarge = String(error?.message) === 'TOO_LARGE';
        res.statusCode = tooLarge ? 413 : 400;
        if (tooLarge) res.setHeader('connection', 'close');
        res.end(tooLarge ? '单文件上传上限 32 MiB' : String(error?.message ?? error));
        return;
      }
      const append = url.searchParams.get('append') === '1';
      const temp = join(tmpdir(), `dsh-rc-upload-${randomBytes(6).toString('hex')}`);
      try {
        writeFileSync(temp, body, { mode: 0o600 });
        const result = await execOverSocket(cover, `cat ${append ? '>>' : '>'} ${singleQuote(filePath)}`, {
          stdinPath: temp,
          timeoutMs: 60000,
        });
        if (result.code !== 0) {
          res.statusCode = 502;
          res.end(`write failed: exit ${String(result.code)}`);
          return;
        }
      } catch (error) {
        res.statusCode = 502;
        res.end(String(error?.message ?? error));
        return;
      } finally {
        rmSync(temp, { force: true });
      }
      res.statusCode = 200;
      res.setHeader('content-type', 'application/json; charset=utf-8');
      res.end(JSON.stringify({ ok: true, path: filePath, bytes: body.length }));
    })();
  };

  /** 删除：只删普通文件，不删目录；敏感路径拒绝。 */
  const deleteHandler = (req, res) => {
    void (async () => {
      const denied = writeAllowed(req);
      if (denied !== null) {
        res.statusCode = denied === 'method' ? 405 : 403;
        res.end(denied);
        return;
      }
      const url = parsePanelUrl(req);
      if (url === undefined) {
        res.statusCode = 400;
        res.end('bad url');
        return;
      }
      const cover = lookupConsole(url.searchParams.get('pid') ?? '');
      if (cover === undefined) {
        res.statusCode = 404;
        res.end('console not found');
        return;
      }
      const filePath = url.searchParams.get('path') ?? '';
      const problem = validateRemoteFilePath(filePath);
      if (problem !== null) {
        res.statusCode = 400;
        res.end(problem);
        return;
      }
      if (filePath === '/') {
        res.statusCode = 400;
        res.end('refuse root');
        return;
      }
      if (isSensitiveRemotePath(filePath, await remoteHome(cover))) {
        res.statusCode = 403;
        res.end('sensitive path');
        return;
      }
      try {
        const quoted = singleQuote(filePath);
        const result = await execOverSocket(cover, `test -f ${quoted} && rm -f -- ${quoted} && printf DELETED`, {
          timeoutMs: 15000,
        });
        if (!String(result?.stdout ?? '').includes('DELETED')) {
          res.statusCode = 404;
          res.end('not a regular file');
          return;
        }
      } catch (error) {
        res.statusCode = 502;
        res.end(String(error?.message ?? error));
        return;
      }
      res.statusCode = 200;
      res.setHeader('content-type', 'application/json; charset=utf-8');
      res.end(JSON.stringify({ ok: true, path: filePath }));
    })();
  };

  /** 读一个文本文件给面板编辑器；超过上限或含 NUL 就拒绝，不做二进制硬编。 */
  const readHandler = (req, res) => {
    void (async () => {
      if (req.method !== 'GET') {
        res.statusCode = 405;
        res.end();
        return;
      }
      if (!sameOriginRequest(req)) {
        res.statusCode = 403;
        res.end('forbidden');
        return;
      }
      const url = parsePanelUrl(req);
      if (url === undefined) {
        res.statusCode = 400;
        res.end('bad url');
        return;
      }
      const cover = lookupConsole(url.searchParams.get('pid') ?? '');
      if (cover === undefined) {
        res.statusCode = 404;
        res.end('console not found');
        return;
      }
      const filePath = url.searchParams.get('path') ?? '';
      const problem = validateRemoteFilePath(filePath);
      if (problem !== null) {
        res.statusCode = 400;
        res.end(problem);
        return;
      }
      try {
        const result = await execOverSocket(cover, `cat ${singleQuote(filePath)}`, {
          timeoutMs: 15000,
          maxBytes: EDIT_LIMIT_BYTES,
        });
        if (result.code !== 0) {
          res.statusCode = 404;
          res.end('not readable');
          return;
        }
        const text = String(result.stdout ?? '');
        if (text.includes('\u0000')) {
          res.statusCode = 415;
          res.end('binary file: 面板编辑器只处理文本');
          return;
        }
        if (result.truncated === true || Buffer.byteLength(text, 'utf8') >= EDIT_LIMIT_BYTES) {
          res.statusCode = 413;
          res.end(`file too large: 编辑器上限 ${EDIT_LIMIT_BYTES} 字节`);
          return;
        }
        res.statusCode = 200;
        res.setHeader('content-type', 'application/json; charset=utf-8');
        res.setHeader('cache-control', 'no-store');
        res.end(JSON.stringify({ path: filePath, content: text, bytes: Buffer.byteLength(text, 'utf8') }));
      } catch (error) {
        res.statusCode = 502;
        res.end(String(error?.message ?? error));
      }
    })();
  };

  /**
   * SSH 配置里的主机候选：给设置页的「导入预览」用。只解析 Host/User/Port/ProxyJump，
   * 不读 IdentityFile 之外的东西，也不回任何密钥内容。
   */
  /**
   * 面板主机元信息：别名 + 跳板链路 + 静态校验结论。只读、不连 ssh、不碰凭据。
   * 只回链路结论，不回 HostName 之外的网络细节（面板用不到，少暴露一层）。
   */
  const hostsMetaHandler = (req, res) => {
    if (req.method !== 'GET') {
      res.statusCode = 405;
      res.end();
      return;
    }
    if (!sameOriginRequest(req)) {
      res.statusCode = 403;
      res.end('forbidden');
      return;
    }
    let hosts;
    try {
      let text = '';
      try {
        text = readFileSync(SSH_CONFIG, 'utf8');
      } catch {
        text = '';
      }
      hosts = panelHostMeta(text, configHostLines()).map((entry) => ({
        host: entry.host,
        ...(entry.user === undefined || entry.user === '' ? {} : { user: entry.user }),
        ...(entry.port === undefined || entry.port === '' ? {} : { port: entry.port }),
        jumpChain: Array.isArray(entry.jumpChain) ? entry.jumpChain : [],
        jumpOk: entry.jumpOk === true,
        ...(entry.jumpProblem === undefined ? {} : { jumpProblem: entry.jumpProblem }),
        source: entry.source,
      }));
    } catch (error) {
      res.statusCode = 500;
      res.end(String(error?.message ?? error));
      return;
    }
    res.statusCode = 200;
    res.setHeader('content-type', 'application/json; charset=utf-8');
    res.setHeader('cache-control', 'no-store');
    res.end(JSON.stringify({ hosts }));
  };

  const sshConfigHandler = (req, res) => {
    void (async () => {
      if (req.method !== 'GET') {
        res.statusCode = 405;
        res.end();
        return;
      }
      if (!sameOriginRequest(req)) {
        res.statusCode = 403;
        res.end('forbidden');
        return;
      }
      let candidates;
      try {
        let text = '';
        try {
          text = readFileSync(SSH_CONFIG, 'utf8');
        } catch {
          text = '';
        }
        candidates = importPreview(text);
      } catch (error) {
        res.statusCode = 500;
        res.end(String(error?.message ?? error));
        return;
      }
      res.statusCode = 200;
      res.setHeader('content-type', 'application/json; charset=utf-8');
      res.setHeader('cache-control', 'no-store');
      res.end(JSON.stringify({ hosts: candidates }));
    })();
  };

  try {
    disposers.push(webServer.register({ kind: 'exact', path: STATUS_ROUTE, handler }));
  } catch (error) {
    debug(`status route not registered: ${String(error?.message ?? error)}`);
  }
  try {
    disposers.push(webServer.register({ kind: 'exact', path: FILES_ROUTE, handler: fileHandler }));
  } catch (error) {
    debug(`files route not registered: ${String(error?.message ?? error)}`);
  }
  for (const [path, routeHandler, label] of [
    [FILES_DOWNLOAD_ROUTE, downloadHandler, 'download'],
    [FILES_UPLOAD_ROUTE, uploadHandler, 'upload'],
    [FILES_DELETE_ROUTE, deleteHandler, 'delete'],
    [FILES_READ_ROUTE, readHandler, 'read'],
    [FILES_HOME_ROUTE, homeHandler, 'home'],
    [FILES_SSH_CONFIG_ROUTE, sshConfigHandler, 'ssh-config'],
    [HOSTS_META_ROUTE, hostsMetaHandler, 'hosts-meta'],
  ]) {
    try {
      disposers.push(webServer.register({ kind: 'exact', path, handler: routeHandler }));
    } catch (error) {
      debug(`${label} route not registered: ${String(error?.message ?? error)}`);
    }
  }
  let active = true;
  const disposeAll = () => {
    if (!active) return;
    active = false;
    for (const dispose of disposers) {
      try {
        dispose();
      } catch {
        /* 已随 webServer 卸载 */
      }
    }
    // 旧实例晚到的 dispose 不能误删新实例刚注册的路由。
    if (registry.get(webServer) === disposeAll) registry.delete(webServer);
  };
  registry.set(webServer, disposeAll);
  return disposeAll;
}

/** 时间线的人类可读输出；每个会话几行，够判断「这段时间做了什么」。 */
function formatTimeline(groups) {
  if (groups.length === 0) return 'timeline: 0 个会话（换一个 since 或去掉 session 过滤再看）';
  const lines = [`timeline: ${String(groups.length)} 个会话`];
  for (const group of groups) {
    lines.push('');
    lines.push(`${group.session}${group.pid === undefined ? '' : `（pid ${String(group.pid)}）`}`);
    lines.push(`  时间：${new Date(group.startedAt).toISOString()} → ${new Date(group.endedAt).toISOString()}`);
    lines.push(`  命令：${String(group.commands)} 条${group.failed > 0 ? `（失败 ${String(group.failed)}）` : ''} · 传输 ${String(group.transfers)} · 转发 ${String(group.forwards)} · 审批 ${String(group.approvals)}`);
    if (group.last !== undefined) lines.push(`  最近一条：${group.last}`);
  }
  return lines.join('\n');
}

function auditSize() {
  return auditFiles().reduce((sum, file) => {
    try {
      return sum + statSync(file).size;
    } catch {
      return sum;
    }
  }, 0);
}

function rotateAudit() {
  try {
    if (statSync(AUDIT_FILE).size < auditLimit()) return;
  } catch {
    return;
  }
  try {
    rmSync(`${AUDIT_FILE}.${AUDIT_KEEP_FILES}`, { force: true });
  } catch {
    /* ignore */
  }
  for (let index = AUDIT_KEEP_FILES - 1; index >= 1; index -= 1) {
    try {
      renameSync(`${AUDIT_FILE}.${index}`, `${AUDIT_FILE}.${index + 1}`);
    } catch {
      /* 该文件不存在 */
    }
  }
  try {
    renameSync(AUDIT_FILE, `${AUDIT_FILE}.1`);
  } catch {
    /* ignore */
  }
}

/** 记一条审计。cover 可以为空（例如审批发生在拿不到 console 的场景）。 */
function audit(cover, event) {
  if (auditOff()) return;
  const record = {
    at: new Date().toISOString(),
    t: Date.now(),
    ...(cover?.pid === undefined ? {} : { pid: String(cover.pid) }),
    // 记 pid 也要记会话：同一宿主进程里多个会话各开终端时，事后只凭 pid 追不到「谁用的」
    ...(cover?.sessionId === undefined ? {} : { session: String(cover.sessionId) }),
    ...(cover?.host === undefined || cover.host === '' ? {} : { host: cover.host }),
    ...event,
  };
  for (const key of ['cmd', 'path', 'target', 'reason']) {
    if (typeof record[key] === 'string') record[key] = redact(record[key]);
  }
  try {
    appendFileSync(AUDIT_FILE, `${JSON.stringify(record)}\n`);
    auditWrites += 1;
    if (auditWrites === 1) {
      try {
        chmodSync(AUDIT_FILE, 0o600);
      } catch {
        /* ignore */
      }
    }
    if (auditWrites % 100 === 0) rotateAudit();
  } catch (error) {
    debug(`audit write failed: ${String(error?.message ?? error)}`);
  }
}

function readAudit({ cursor = 0, maxBytes = 65536, tool } = {}) {
  const files = auditFiles();
  const chunks = [];
  let skip = Math.max(0, Math.floor(cursor));
  let read = 0;
  const total = auditSize();
  for (const file of files) {
    let size = 0;
    try {
      size = statSync(file).size;
    } catch {
      continue;
    }
    if (skip >= size) {
      skip -= size;
      continue;
    }
    const from = skip;
    skip = 0;
    const want = Math.min(size - from, maxBytes - read);
    if (want <= 0) break;
    const buffer = Buffer.alloc(want);
    const fd = openSync(file, 'r');
    try {
      readSync(fd, buffer, 0, want, from);
    } finally {
      closeSync(fd);
    }
    chunks.push(buffer);
    read += want;
    if (read >= maxBytes) break;
  }
  const raw = Buffer.concat(chunks);
  const next = Math.min(total, Math.max(0, Math.floor(cursor)) + raw.length);
  const lines = raw.toString('utf8').split('\n').filter((line) => line.trim() !== '');
  let selected = lines;
  let skipped = 0;
  if (tool !== undefined && tool !== '') {
    selected = lines.filter((line) => {
      try {
        return JSON.parse(line).tool === tool;
      } catch {
        return false;
      }
    });
    skipped = lines.length - selected.length;
  }
  return { cursor: next, total, data: selected.join('\n'), lines: lines.length, filtered: skipped, rotated: cursor > total };
}

const AUDIT_COLUMNS = [
  'at',
  'pid',
  'host',
  'tool',
  'action',
  'cmd',
  'path',
  'bytes',
  'exit',
  'status',
  'ms',
  'hits',
  'outcome',
  'id',
  'listen',
  'target',
  'verified',
];

/** 导出审计：jsonl 原文，或 csv（固定列，数组用 | 连接）。返回值里的 records 是解析成功的条数。 */
function exportAudit({ localPath, format = 'jsonl' }) {
  const parts = [];
  for (const file of auditFiles()) {
    try {
      parts.push(readFileSync(file, 'utf8'));
    } catch {
      /* ignore */
    }
  }
  const jsonl = parts.join('');
  const records = jsonl
    .split('\n')
    .filter((line) => line.trim() !== '')
    .map((line) => {
      try {
        return JSON.parse(line);
      } catch {
        return undefined;
      }
    })
    .filter((record) => record !== undefined);
  if (format === 'csv') {
    const escape = (value) => {
      if (value === undefined || value === null) return '';
      const text = Array.isArray(value) ? value.join('|') : typeof value === 'object' ? JSON.stringify(value) : String(value);
      return /[",\n]/u.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
    };
    const csv = [AUDIT_COLUMNS.join(','), ...records.map((record) => AUDIT_COLUMNS.map((column) => escape(record[column])).join(','))].join('\n') + '\n';
    mkdirSync(dirname(localPath), { recursive: true });
    writeFileSync(localPath, csv, { mode: 0o600 });
    return { records: records.length, bytes: Buffer.byteLength(csv), format };
  }
  mkdirSync(dirname(localPath), { recursive: true });
  writeFileSync(localPath, jsonl, { mode: 0o600 });
  return { records: records.length, bytes: Buffer.byteLength(jsonl), format };
}

class Console {
  constructor(pid, handle, tee, spec) {
    this.pid = pid;
    this.handle = handle;
    this.tee = tee;
    this.spec = spec;
    this.createdAt = Date.now();
    this.decoder = new TextDecoder();
    this.text = '';
    this.capture = null;
    this.events = [];
    this.bytes = 0;
    this.host = undefined;
    this.socket = undefined;
    this.terminalId = undefined;
    this.ended = false;
    this.exit = undefined;
    this.pending = null;
    // 日志路径在 spawn 时锁定：识别出主机后只改名，不改写事件去向
    this.logPath = join(LOG_DIR, `local.${pid}.jsonl`);
    // 命令框架方式：unknown → osc（PROMPT_COMMAND 钩子）/ sentinel（__dsh 包一层）
    this.framing = 'unknown';
    this.dEvents = [];
    this.dCarry = '';
    this.dSeq = 0;
    this.initPromise = null;
    this.autoInitTimer = null;
    this.autoInitAttempts = 0;
  }

  /**
   * 首次执行前注入一次 shell 函数，之后每条命令只写 `__dsh <nonce> '<cmd>'`，
   * 窗口里看到的是这行短命令，而不是一长串 printf 哨兵。
   * 注入失败（远端不是 bash 之类）时退回 inline 拼串。
   */
  async ensureFraming() {
    if (this.framing !== 'unknown') return this.framing;
    if (this.initPromise !== null) return this.initPromise;
    this.initPromise = this.doEnsureFraming();
    try {
      return await this.initPromise;
    } finally {
      this.initPromise = null;
    }
  }

  async doEnsureFraming() {
    if (this.framing !== 'unknown') return this.framing;
    if (FORCE_SENTINEL) {
      debug(`console pid=${this.pid} sentinel forced by env`);
      return this.ensureSentinelFraming();
    }
    // 包装器可能已经把钩子通过 PROMPT_COMMAND 环境变量带进远端 shell 了：
    // 登录时钩子会先发一个 D 标记，看到它就不用再注入，窗口里没有任何噪音。
    if (this.dEvents.length >= 1) {
      this.framing = 'osc';
      debug(`console pid=${this.pid} framing=osc (preinstalled hook)`);
      return this.framing;
    }
    // 先试 OSC 133 路线：把命令结束/退出码交给 shell 的 PROMPT_COMMAND 钩子。
    // 注入期间用 stty -echo 关掉输入回显，窗口里只看到一行 stty -echo，其余全部隐藏。
    try {
      this.capture = '';
      this.dEvents.length = 0;
      this.dCarry = '';
      // 注意：这里不能先把 framing 设成 sentinel —— 校准失败后要落到 ensureSentinelFraming()
      // 去试 __dsh 函数框架，提前设成 sentinel 会让它直接早退、只能走 inline。
      // 初始化：关回显 → 注入钩子 → 清屏 + 恢复回显。
      // 关回显期间命令之间没有换行、提示符会堆叠，但最后的 clear 会把它们全部抹掉，
      // 所以不需要逐行擦除（那种做法在窄终端会错位）。
      const initLine =
        ' HISTCONTROL="${HISTCONTROL:+$HISTCONTROL:}ignorespace"; ' +
        " __dsh_pc(){ r=$?; printf '\\033]1337;DSH;D;%d\\007' \"$r\"; }; " +
        ' PROMPT_COMMAND="__dsh_pc${PROMPT_COMMAND:+; $PROMPT_COMMAND}"';
      const hide = process.env.DSH_RC_NO_CLEAR !== '1';
      this.capture = '';
      this.dEvents.length = 0;
      this.dCarry = '';
      if (hide) {
        await this.write('stty -echo\r');
        await new Promise((resolve) => setTimeout(resolve, 150));
        await this.write(`${initLine}\r`);
        // 清屏（含 scrollback）+ 恢复回显 + 校准命令
        await this.write(" printf '\\033[2J\\033[3J\\033[H'; stty echo; :\r");
      } else {
        await this.write(`${initLine}\r`);
        await this.write(' :\r');
      }
      const deadline = Date.now() + 6000;
      while (Date.now() < deadline) {
        if (this.ended) break;
        if (this.dEvents.length >= 1) {
          this.framing = 'osc';
          debug(`console pid=${this.pid} framing=osc (hidden=${String(hide)})`);
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, POLL_MS));
      }
      this.capture = null;
      if (this.framing === 'osc') return this.framing;
      // 恢复失败保护：确保回显是开的，否则用户输入会看不见
      debug(`console pid=${this.pid} osc calibration failed, restoring echo then trying sentinel`);
      try {
        await this.write('stty echo\r');
      } catch {
        /* ignore */
      }
    } catch (error) {
      debug(`osc calibration error pid=${this.pid}: ${String(error?.message ?? error)}`);
      this.capture = null;
      try {
        await this.write('stty echo\r');
      } catch {
        /* ignore */
      }
    }
    if (this.framing !== 'unknown') return this.framing;
    return this.ensureSentinelFraming();
  }

  async ensureSentinelFraming() {
    if (this.framing !== 'unknown') return this.framing;
    const nonce = Math.random().toString(16).slice(2, 10);
    const init =
      "__dsh(){ n=$1; shift; printf '\\033]1337;DSH;B;%s\\007' \"$n\"; eval \"$*\"; r=$?; " +
      "printf '\\033]1337;DSH;E;%s;%d\\007' \"$n\" \"$r\"; return $r; }";
    this.framing = 'inline';
    try {
      this.capture = '';
      await this.write(`${init}\r`);
      await this.write(`__dsh ${nonce} 'echo __DSH_PROBE_OK'\r`);
      const deadline = Date.now() + 4000;
      const re = END_RE(nonce);
      while (Date.now() < deadline) {
        if (this.ended) break;
        if (this.capture !== null && re.test(this.capture)) {
          this.framing = 'function';
          debug(`console pid=${this.pid} framing=function`);
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, POLL_MS));
      }
      if (this.framing !== 'function') debug(`console pid=${this.pid} framing falls back to inline`);
    } catch (error) {
      debug(`framing probe failed pid=${this.pid}: ${String(error?.message ?? error)}`);
    } finally {
      this.capture = null;
    }
    return this.framing;
  }

  feed(buffer) {
    this.bytes += buffer.length;
    let chunk = this.decoder.decode(buffer, { stream: true });
    // 跨 chunk 的 "\r\n"：先把孤立的尾部 \r 挂起，避免被当成"行内覆盖"
    if (this.holdCr === true) {
      chunk = `\r${chunk}`;
      this.holdCr = false;
    }
    if (chunk.endsWith('\r')) {
      this.holdCr = true;
      chunk = chunk.slice(0, -1);
    }
    if (chunk.length === 0) return;
    // 扫描 shell 钩子（PROMPT_COMMAND）发出的命令结束标记 D;<code>
    {
      const scan = this.dCarry + chunk;
      const prevLen = this.dCarry.length;
      const dRe = /\x1b\]1337;DSH;D;(\d+)\x07/g;
      let match;
      while ((match = dRe.exec(scan)) !== null) {
        // 只跳过「完全落在上一块 carry 里、已经记过」的事件；跨两块被切开的 D 标记
        // 必须在本轮补齐，否则这次命令的结束标记会被整个丢掉，run() 只能等到超时。
        if (match.index + match[0].length <= prevLen) continue;
        this.dSeq = (this.dSeq ?? 0) + 1;
        this.dEvents.push({ code: Number(match[1]), at: Date.now(), seq: this.dSeq });
        writeEvent(this, { t: Date.now(), k: 'shell-exit', code: Number(match[1]), via: 'osc' });
      }
      if (this.dEvents.length > 200) this.dEvents.splice(0, this.dEvents.length - 200);
      this.dCarry = scan.slice(-64);
    }
    const clean = sanitize(chunk);
    this.text += clean;
    if (this.text.length > MAX_TEXT_CHARS) this.text = this.text.slice(-MAX_TEXT_CHARS);
    if (this.capture !== null) {
      // 哨兵本身是 OSC 序列，必须用原始字节匹配，不能用剥过 ANSI 的文本
      this.capture += chunk;
      if (this.capture.length > MAX_TEXT_CHARS) this.capture = this.capture.slice(-MAX_TEXT_CHARS);
    }
    writeEvent(this, { t: Date.now(), k: 'out', s: clean });
    this.maybeAutoInit();
  }

  /** 登录后一旦看到稳定的 shell 提示符，就自动注入钩子并清屏（不用等 agent 第一条命令）。 */
  maybeAutoInit() {
    if (this.framing !== 'unknown' || this.ended || this.pending !== null) return;
    if (this.autoInitTimer !== null) clearTimeout(this.autoInitTimer);
    this.autoInitTimer = setTimeout(() => {
      this.autoInitTimer = null;
      void this.autoInitialize();
    }, 700);
    this.autoInitTimer.unref?.();
  }

  async autoInitialize() {
    if (this.framing !== 'unknown' || this.ended || this.pending !== null) return;
    if (this.autoInitAttempts >= 3) return; // 连续失败就别再往终端里写初始化命令了
    if (this.authBlocked()) return; // 还停在密码/指纹确认，绝不写入
    const last = this.lastLine();
    if (!/[#$>] ?$/u.test(last)) return; // 不像 shell 提示符
    hydrate(this);
    if (this.host === undefined || this.socket === undefined) return;
    this.autoInitAttempts += 1;
    debug(`auto-init on prompt pid=${this.pid} attempt=${this.autoInitAttempts}`);
    rememberHost(this);
    try {
      await this.ensureFraming();
    } catch (error) {
      debug(`auto-init failed pid=${this.pid}: ${String(error?.message ?? error)}`);
    }
  }

  /** 清屏 + 清 scrollback，让初始化噪音不留在窗口里。 */
  async clearScreen() {
    if (process.env.DSH_RC_NO_CLEAR === '1') return;
    if (this.clearedOnce === true) return;
    this.clearedOnce = true;
    try {
      await this.write("printf '\\033[2J\\033[3J\\033[H'\r");
    } catch {
      /* ignore */
    }
  }

  /** 最后一行（用于认证护栏与状态摘要） */
  lastLine() {
    const tail = this.text.slice(-AUTH_TAIL_CHARS);
    const lines = tail.split('\n');
    return (lines[lines.length - 1] ?? '').trim();
  }

  authBlocked() {
    const tail = this.text.slice(-AUTH_TAIL_CHARS);
    const last = tail.split('\n').slice(-1)[0] ?? '';
    return AUTH_RE.test(last) || AUTH_RE.test(tail.slice(-120));
  }

  async write(text) {
    if (this.ended) throw new Error('CONSOLE_CLOSED: 终端已结束，请在右侧栏新建 ssh 终端');
    writeEvent(this, { t: Date.now(), k: 'agent', s: text });
    if (!chunkedWrites()) {
      await this.handle.write(text);
      return;
    }
    // Windows ConPTY：整行一次写入会丢中间帧，按小片喂（issue #26 的实测值）。
    for (const slice of writeSlices(text)) {
      // eslint-disable-next-line no-await-in-loop
      await this.handle.write(slice);
      if (WIN_WRITE_GAP_MS > 0) {
        // eslint-disable-next-line no-await-in-loop
        await new Promise((resolve) => setTimeout(resolve, WIN_WRITE_GAP_MS));
      }
    }
  }

  async run(command, timeoutMs) {
    if (this.ended) throw new Error('CONSOLE_CLOSED: 终端已结束，请在右侧栏新建 ssh 终端');
    if (this.authBlocked()) {
      throw new Error('AUTH_REQUIRED: 终端当前在等待你本人完成 ssh 认证/主机指纹确认，agent 不允许写入');
    }
    if (this.pending !== null) throw new Error('SEND_ACTIVE: 上一条命令还没结束');
    const framing = await this.ensureFraming();
    const nonce = Math.random().toString(16).slice(2, 10);
    if (framing === 'osc') {
      const started = Date.now();
      this.capture = '';
      this.pending = { nonce, started };
      const fromSeq = (this.dSeq ?? 0) + 1;
      const framedForOsc = frameCommandText(command);
      try {
        await this.write(` ${framedForOsc}\r`);
        const deadline = started + timeoutMs;
        while (Date.now() < deadline) {
          if (this.ended) break;
          // 按单调序号找命令结束后产生的第一个 D 事件：dEvents 有上限，用下标
          // 会在数组被裁剪时错位（甚至拿到 undefined），序号不会。
          const event = this.dEvents.find((entry) => entry.seq >= fromSeq);
          if (event !== undefined) {
            const captured = this.capture ?? '';
            const dIndex = captured.lastIndexOf('\x1b]1337;DSH;D;');
            const end = dIndex >= 0 ? dIndex : captured.length;
            const beforeEnd = captured.slice(0, end);
            const blockSkip = framedForOsc.includes('\n') ? echoSkipBlock(beforeEnd, framedForOsc) : 0;
            const from = blockSkip > 0 ? blockSkip : echoSkipLength(beforeEnd, command);
            const body = captured.slice(from, end).replace(/^\r?\n/, '').replace(/\r/g, '');
            writeEvent(this, {
              t: Date.now(),
              k: 'exec',
              code: event.code,
              ms: Date.now() - started,
              cmd: stripArgs(command),
              via: 'osc',
            });
            return { status: 'done', stdout: sanitize(body), exitCode: event.code, ms: Date.now() - started };
          }
          await new Promise((resolve) => setTimeout(resolve, POLL_MS));
        }
        // 没有收到 D 事件但屏幕看起来已经回到提示符：多半是 PROMPT_COMMAND 钩子被覆盖/丢了
        // （source 了别的 rc、进了嵌套 shell 等）。重置 framing，下一条命令会重新探测并重装钩子。
        const tailLines = this.text.replace(/\s+$/u, '').split('\n');
        const lastNonEmpty = (tailLines[tailLines.length - 1] ?? '').trim();
        const hookLost = !this.ended && /[#$>] ?$/u.test(lastNonEmpty);
        if (hookLost) {
          this.framing = 'unknown';
          this.dEvents.length = 0;
          this.dCarry = '';
          debug(`osc hook lost pid=${this.pid}; re-probe on next run`);
        }
        return {
          status: this.ended ? 'closed' : 'timeout',
          stdout: sanitize((this.capture ?? '').replace(/\r/g, '')).slice(-8000),
          exitCode: null,
          ms: Date.now() - started,
          note: this.ended
            ? ENDED_NOTE
            : hookLost
              ? `超过 ${timeoutMs} ms 没有收到 shell 结束标记（PROMPT_COMMAND 钩子可能被覆盖/丢失）；下一条命令会重新探测并重装钩子；可用 remote_log 继续看增量`
              : `超过 ${timeoutMs} ms 未结束；可用 remote_log 继续看增量`,
        };
      } finally {
        this.capture = null;
        this.pending = null;
      }
    }
    const framed =
      framing === 'function' ? `__dsh ${nonce} ${singleQuote(command)}` : inlineFramed(command, nonce);
    const started = Date.now();
    this.capture = '';
    this.pending = { nonce, started };
    try {
      await this.write(`${framed}\r`);
      const deadline = started + timeoutMs;
      const re = END_RE(nonce);
      while (Date.now() < deadline) {
        if (this.ended) break;
        if (this.capture !== null) {
          const match = this.capture.match(re);
          if (match !== null) {
            const bMarker = beginMarker(nonce);
            const bIndex = this.capture.indexOf(bMarker);
            const body =
              bIndex >= 0
                ? this.capture.slice(bIndex + bMarker.length, match.index)
                : this.capture.slice(0, match.index);
            writeEvent(this, {
              t: Date.now(),
              k: 'exec',
              nonce,
              code: Number(match[1]),
              ms: Date.now() - started,
              cmd: stripArgs(command),
            });
            return {
              status: 'done',
              stdout: sanitize(body).replace(/^\r?\n/, '').replace(/\r/g, ''),
              exitCode: Number(match[1]),
              ms: Date.now() - started,
            };
          }
        }
        await new Promise((resolve) => setTimeout(resolve, POLL_MS));
      }
      return {
        status: this.ended ? 'closed' : 'timeout',
        stdout: sanitize(this.capture ?? '').replace(/\r/g, '').slice(-8000),
        exitCode: null,
        ms: Date.now() - started,
        note: this.ended ? ENDED_NOTE : `超过 ${timeoutMs} ms 未结束；可用 remote_log 继续看增量`,
      };
    } finally {
      this.capture = null;
      this.pending = null;
    }
  }

  /** 会话结束即删除磁盘日志；保留内存事件供当场 remote_log 回看。 */
  deleteLog() {
    for (const file of [this.logPath, `${this.logPath}.1`, `${this.logPath}.2`, `${this.logPath}.3`]) {
      try {
        rmSync(file, { force: true });
      } catch {
        /* ignore */
      }
    }
    debug(`log removed pid=${this.pid}`);
  }

  screen(lines) {
    const all = this.text.replace(/\s+$/u, '').split('\n');
    return all.slice(Math.max(0, all.length - lines)).join('\n');
  }
}

function attachHandle(cover) {
  const { handle, tee } = cover;
  handle.output.pipe(tee);
  handle.output.on('data', (chunk) => {
    try {
      cover.feed(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
    } catch (error) {
      debug(`feed failed: ${String(error?.message ?? error)}`);
    }
  });
  handle.output.on('end', () => settle(cover, { exitCode: null }));
  handle.output.on('error', (error) => {
    debug(`output error pid=${cover.pid}: ${String(error?.message ?? error)}`);
    settle(cover, { exitCode: null });
  });
  handle.done?.then(
    (outcome) => settle(cover, outcome ?? {}),
    (error) => settle(cover, { error: String(error?.message ?? error) }),
  );
}

function settle(cover, outcome) {
  if (cover.ended) return;
  cover.ended = true;
  cover.exit = outcome;
  writeEvent(cover, {
    t: Date.now(),
    k: 'mk',
    kind: 'pty-end',
    exitCode: outcome?.exitCode ?? null,
    signal: outcome?.signal ?? null,
  });
  audit(cover, {
    tool: 'session',
    action: 'end',
    exit: outcome?.exitCode ?? null,
    signal: outcome?.signal ?? null,
  });
  debug(`PTY ended pid=${cover.pid} ${JSON.stringify(outcome ?? {})}`);
  killForwardsFor(cover);
  cleanupRendezvous(cover);
  cover.deleteLog();
  const timer = S.graceTimers.get(cover.pid);
  if (timer !== undefined) {
    clearTimeout(timer);
    S.graceTimers.delete(cover.pid);
  }
}

/* ─────────────── 文件传输与端口转发（复用已认证的 ControlMaster socket） ─────────────── */

/**
 * 传输与转发都走用户已经完成认证的那个 ControlMaster socket：插件不接触凭据、
 * 不重新认证。socket 一旦消失（终端关闭 / 远端 shell 退出），这些调用立刻失败
 * （BatchMode=yes），不会退回交互式提示，也不会悄悄建立第二条非认证连接。
 */
/**
 * 单文件传输上限：默认 256 MB，设置页可改（1–2048 MB），无界面部署也能用
 * DSH_RC_MAX_TRANSFER_MB 环境变量。配置写错时退回默认值：上限永远不能变成
 * Infinity（等于没有上限）或者 0（等于谁都传不了）。
 */
const DEFAULT_MAX_TRANSFER_MB = 256;
const MIN_MAX_TRANSFER_MB = 1;
const MAX_MAX_TRANSFER_MB = 2048;
const MAX_TEXT_WRITE_BYTES = 256 * 1024;

/** volatile 字段在 schemastery 里是 `{ get() }` 包装：先拆开再交给 resolve。 */
function configNumber(raw, fallback) {
  if (typeof raw === 'number') return raw;
  const value = raw !== null && typeof raw === 'object' && typeof raw.get === 'function' ? raw.get() : undefined;
  return typeof value === 'number' ? value : fallback;
}

/** 纯函数，便于测试：设置值优先，其次环境变量，取整后夹到 [1, 2048]。 */
function resolveMaxTransferMB(configValue, envValue = process.env.DSH_RC_MAX_TRANSFER_MB) {
  for (const raw of [configValue, envValue]) {
    if (raw === undefined || raw === null || raw === '') continue;
    const value = Number(raw);
    if (!Number.isFinite(value)) continue;
    return Math.min(MAX_MAX_TRANSFER_MB, Math.max(MIN_MAX_TRANSFER_MB, Math.round(value)));
  }
  return DEFAULT_MAX_TRANSFER_MB;
}

/** 当前生效的上限（MB）。每次调用重读配置，设置页保存后不用重载插件。 */
function maxTransferMB() {
  return resolveMaxTransferMB(configNumber(S.config?.maxTransferMB, undefined));
}

function maxTransferBytes() {
  return maxTransferMB() * 1024 * 1024;
}

/** 超限报错统一带上「去哪改」，否则用户只看到一个数字，不知道怎么办。 */
function tooLargeError(size, limitBytes, channel = 'socket') {
  const mb = Math.round(limitBytes / (1024 * 1024));
  const hint =
    channel === 'pty'
      ? `PTY 通道硬上限 1 MiB（没有 ControlMaster）；当前单文件上限设置 ${maxTransferMB()} MB，大文件请在支持 ControlMaster 的平台传`
      : `可在插件设置页「单文件传输上限」或环境变量 DSH_RC_MAX_TRANSFER_MB 调整（当前 ${mb} MB）`;
  return new Error(`FILE_TOO_LARGE: ${size} 字节，上限 ${limitBytes} 字节（${mb} MB）；${hint}`);
}
const TRANSFER_TIMEOUT_MS = 120000;
const FORWARD_READY_TIMEOUT_MS = 8000;

const transferTimeout = (value) =>
  Number.isFinite(value) && value > 0 ? Math.min(Math.floor(value), 600000) : TRANSFER_TIMEOUT_MS;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** 远端路径里出现 `..` 会让敏感路径判定失效，直接拒绝（请用绝对路径或相对 HOME 的路径）。 */
function normalizeRemotePath(path) {
  const text = String(path ?? '').trim();
  if (text.length === 0) throw new Error('BAD_PATH: 远端路径为空');
  if (text.includes('\0')) throw new Error('BAD_PATH: 远端路径包含 NUL 字符');
  if (text.split('/').includes('..')) {
    throw new Error('REMOTE_PATH_UNSAFE: 远端路径不允许出现 `..`（请用绝对路径或相对 HOME 的路径）');
  }
  return text;
}

/**
 * 写入这些路径会改变登录方式或系统配置——写错一次就可能把自己锁在门外，
 * 所以即使是常规写文件，也要求一次人工审批。
 */
const SENSITIVE_WRITE_PATTERNS = [
  { id: 'ssh-dir', re: /(?:^|\/)\.ssh\//u },
  { id: 'authorized-keys', re: /authorized_keys2?$/u },
  { id: 'etc', re: /^\/etc\//u },
  { id: 'root', re: /^\/root\//u },
  { id: 'boot', re: /^\/boot\//u },
  { id: 'sudoers', re: /(?:^|\/)sudoers(?:\.d\/|$)/u },
  { id: 'shell-profile', re: /(?:^|\/)(?:\.bashrc|\.bash_profile|\.bash_login|\.profile|\.zshrc|\.zprofile|\.zshenv)$/u },
  { id: 'systemd-unit', re: /^\/etc\/systemd\//u },
];

/** @returns {string[]} 命中的敏感写入类别（空数组表示普通路径）。 */
function sensitiveWriteMatches(path) {
  const text = String(path ?? '');
  const hits = [];
  for (const { id, re } of SENSITIVE_WRITE_PATTERNS) {
    if (re.test(text)) hits.push(id);
  }
  return hits;
}

/** 复用 master socket 的 ssh 参数；`--` 之后的 host 只用于配置解析，连接走已认证的 master。 */
function sshSocketArgv(prefix, cover, extra = []) {
  return [
    ...prefix,
    '-S',
    cover.socket,
    '-o',
    'BatchMode=yes',
    '-o',
    'ControlMaster=no',
    '-o',
    'ConnectTimeout=10',
    '-o',
    'LogLevel=ERROR',
    ...extra,
    '--',
    cover.host,
  ];
}

/** 工具入口：终端必须在，但允许没有 socket（Windows 等没有 ControlMaster 的平台）。 */
function liveConsole(args, exec) {
  const cover = requireConsole(args, exec);
  hydrate(cover);
  if (cover.ended) throw new Error('CONSOLE_CLOSED: 终端已结束，请在右侧栏新建 ssh 终端后重新登录');
  return cover;
}

function hasSocket(cover) {
  return cover.socket !== undefined && cover.socket.length > 0;
}

/** 需要 ControlMaster 的工具入口：没有 socket 时说清楚原因与替代方案。 */
function socketConsole(args, exec) {
  const cover = liveConsole(args, exec);
  if (!hasSocket(cover)) {
    throw new Error(
      'CONSOLE_NOT_CONNECTED: 该终端没有可用的控制 socket（Windows 版 OpenSSH 不支持 ControlMaster）。' +
        '带外执行/传输/端口转发不可用；请改用 remote_run 等走 PTY 的工具。',
    );
  }
  return cover;
}

/** 远端 sha256：有 sha256sum 用 sha256sum，macOS 退回 shasum -a 256。 */
function remoteHashScript(path) {
  const quoted = singleQuote(path);
  return (
    `if command -v sha256sum >/dev/null 2>&1; then sha256sum -- ${quoted} | cut -d' ' -f1; ` +
    `elif command -v shasum >/dev/null 2>&1; then shasum -a 256 -- ${quoted} | cut -d' ' -f1; ` +
    'else echo UNAVAILABLE; fi'
  );
}

function sha256File(path) {
  return new Promise((resolve, reject) => {
    const hash = createHash('sha256');
    const stream = createReadStream(path);
    stream.on('error', reject);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('end', () => resolve(hash.digest('hex')));
  });
}

/* ─────────────── PTY 回退通道（Windows 等没有 ControlMaster 的平台） ─────────────── */

/**
 * Windows 版 OpenSSH 不支持 ControlMaster，拿不到可复用的 socket。这时工具退回
 * 「往同一个 PTY 里写字」：
 *  - 命令会出现在用户窗口里（和 remote_run 一样），输出靠 OSC 哨兵拿退出码；
 *  - 文件走 base64 分块（终端一次输入行有长度上限，分块是必须的），上限 1 MiB；
 *  - 端口转发不可用（没有可复用的已认证连接），直接明确报错。
 * 代价写进工具输出里，不假装和 socket 通道一样。
 */
const PTY_TRANSFER_LIMIT = 1024 * 1024;
const PTY_CHUNK = 2048;
const PTY_PROBE_TIMEOUT_MS = 15000;

function transportOf(cover) {
  return hasSocket(cover) ? 'socket' : 'pty';
}

const base64FlagCache = new Map();

/** GNU base64 用 -d、BSD/macOS 用 -D；每个终端探测一次。 */
async function base64DecodeFlag(cover) {
  const key = String(cover.pid);
  const cached = base64FlagCache.get(key);
  if (cached !== undefined) return cached;
  const probe = await cover.run("printf 'AAAA' | base64 -d >/dev/null 2>&1 && printf DSH-GNU || printf DSH-BSD", PTY_PROBE_TIMEOUT_MS);
  const flag = probe.stdout.includes('DSH-GNU') ? '-d' : '-D';
  base64FlagCache.set(key, flag);
  if (base64FlagCache.size > 32) base64FlagCache.delete(base64FlagCache.keys().next().value);
  return flag;
}

function stripBase64Noise(text) {
  const raw = String(text).replace(/[^A-Za-z0-9+/=]/gu, '');
  const usable = raw.length - (raw.length % 4);
  return raw.slice(0, usable);
}

/** 把一段 buffer 分块 base64 写进远端文件；first 块覆盖、其余追加。 */
async function ptyWriteFile(cover, remotePath, buffer, { append = false } = {}) {
  if (buffer.length > PTY_TRANSFER_LIMIT) {
    throw new Error(
      `TRANSFER_TOO_LARGE: PTY 通道上限 ${PTY_TRANSFER_LIMIT} 字节（当前传输没有 ControlMaster）。` +
        '大文件请在支持 ControlMaster 的平台上传，或用 remote_run 里自己分块处理。',
    );
  }
  const flag = await base64DecodeFlag(cover);
  const quoted = singleQuote(remotePath);
  const data = buffer.toString('base64');
  let first = !append;
  for (let index = 0; index < data.length; index += PTY_CHUNK) {
    const chunk = data.slice(index, index + PTY_CHUNK);
    const redirect = first ? '>' : '>>';
    first = false;
    const result = await cover.run(`printf '%s' '${chunk}' | base64 ${flag} ${redirect} ${quoted}`, PTY_PROBE_TIMEOUT_MS);
    if (result.status !== 'done' || result.exitCode !== 0) {
      throw new Error(
        `PTY_WRITE_FAILED: 分块写入失败（status ${result.status}，exit ${String(result.exitCode)}）；远端文件可能只写了一部分。`,
      );
    }
  }
  return buffer.length;
}

/** 读远端文件：先 base64 编码成文本，再在本地解码（避免终端乱码/控制字符）。 */
async function ptyReadFile(cover, remotePath, maxBytes) {
  if (maxBytes > PTY_TRANSFER_LIMIT) maxBytes = PTY_TRANSFER_LIMIT;
  const encodedLimit = Math.ceil((maxBytes * 4) / 3) + 8;
  const result = await cover.run(`base64 < ${singleQuote(remotePath)} | head -c ${encodedLimit}`, PTY_PROBE_TIMEOUT_MS);
  if (result.status !== 'done') {
    throw new Error(`PTY_READ_FAILED: 读取没有结束（status ${result.status}）`);
  }
  const decoded = Buffer.from(stripBase64Noise(result.stdout), 'base64');
  return {
    buffer: decoded.subarray(0, maxBytes),
    truncated: decoded.length > maxBytes || result.stdout.length >= encodedLimit,
    exitCode: result.exitCode,
  };
}

/** 在 PTY 里算远端 sha256（和 socket 通道用同一套脚本）。 */
async function ptyRemoteHash(cover, remotePath) {
  const result = await cover.run(remoteHashScript(remotePath), PTY_PROBE_TIMEOUT_MS);
  const match = /\b[0-9a-f]{64}\b/u.exec(result.stdout);
  return match === null ? 'UNAVAILABLE' : match[0];
}

/** 在 PTY 里执行一条命令，语义与 remote_exec 一致（只是窗口里看得见）。 */
async function ptyExec(cover, script, timeoutMs) {
  return await cover.run(script, timeoutMs);
}

/* —— 工具在 PTY 通道下的实现：行为一致，但命令/数据会经过用户窗口 —— */

const PTY_NOTE = 'transport: pty（没有 ControlMaster，命令与数据会出现在用户窗口里；单文件上限 1 MiB）';

async function ptyUploadTool(ctx, cover, args, exec) {
  const localPath = String(args.local_path ?? '').trim();
  if (localPath.length === 0) throw new Error('BAD_PATH: local_path 为空');
  const remotePath = normalizeRemotePath(args.remote_path);
  let localStat;
  try {
    localStat = statSync(localPath);
  } catch (error) {
    throw new Error(`LOCAL_NOT_FOUND: 读不到本地文件（${String(error?.message ?? error)}）`);
  }
  if (!localStat.isFile()) throw new Error(`LOCAL_NOT_FILE: ${localPath} 不是普通文件`);
  const limit = Math.min(PTY_TRANSFER_LIMIT, maxTransferBytes());
  if (localStat.size > limit) throw tooLargeError(localStat.size, limit, 'pty');
  await gateSensitiveWrite(ctx, exec, cover, 'remote_upload', remotePath);
  if (args.overwrite !== true) {
    const check = await cover.run(`test -e ${singleQuote(remotePath)} && printf EXISTS`, PTY_PROBE_TIMEOUT_MS);
    if (check.stdout.includes('EXISTS')) throw new Error(`FILE_EXISTS: 远端已存在 ${remotePath}；确认覆盖请传 overwrite: true`);
  }
  const started = Date.now();
  const buffer = readFileSync(localPath);
  await ptyWriteFile(cover, remotePath, buffer);
  const localHash = await sha256File(localPath);
  const remoteHash = await ptyRemoteHash(cover, remotePath);
  if (typeof args.mode === 'string' && args.mode.trim().length > 0) {
    const mode = args.mode.trim();
    if (!/^[0-7]{3,4}$/u.test(mode)) throw new Error('BAD_MODE: mode 必须是 3-4 位八进制，例如 0644');
    await cover.run(`chmod ${mode} ${singleQuote(remotePath)}`, PTY_PROBE_TIMEOUT_MS);
  }
  audit(cover, { tool: 'remote_upload', action: 'upload', path: remotePath, bytes: buffer.length, verified: remoteHash === localHash, transport: 'pty' });
  if (remoteHash !== 'UNAVAILABLE' && remoteHash !== localHash) {
    throw new Error(`UPLOAD_HASH_MISMATCH: 上传后远端 sha256 与本地不一致\nlocal: ${localHash}\nremote: ${remoteHash}`);
  }
  return {
    text: [
      'status: done',
      PTY_NOTE,
      `local: ${localPath}`,
      `remote: ${remotePath}`,
      `bytes: ${buffer.length}`,
      `sha256: ${localHash}`,
      `verified: ${remoteHash === 'UNAVAILABLE' ? 'unavailable（远端没有 sha256sum/shasum）' : 'yes'}`,
      `elapsed_ms: ${Date.now() - started}`,
    ].join('\n'),
  };
}

async function ptyDownloadTool(ctx, cover, args) {
  const remotePath = normalizeRemotePath(args.remote_path);
  const localPath = String(args.local_path ?? '').trim();
  if (localPath.length === 0) throw new Error('BAD_PATH: local_path 为空');
  const quoted = singleQuote(remotePath);
  const info = await cover.run(
    `if [ -d ${quoted} ]; then printf DIR; elif [ -f ${quoted} ]; then wc -c < ${quoted}; else printf MISSING; fi`,
    PTY_PROBE_TIMEOUT_MS,
  );
  const probe = info.stdout.trim();
  if (probe === 'MISSING') throw new Error(`REMOTE_NOT_FOUND: 远端没有 ${remotePath}`);
  if (probe === 'DIR') throw new Error(`REMOTE_IS_DIR: ${remotePath} 是目录，remote_download 只支持单个文件`);
  const size = Number(probe);
  const limit = Math.min(PTY_TRANSFER_LIMIT, maxTransferBytes());
  if (Number.isFinite(size) && size > limit) throw tooLargeError(size, limit, 'pty');
  if (existsSync(localPath) && args.overwrite !== true) {
    throw new Error(`FILE_EXISTS: 本地已存在 ${localPath}；确认覆盖请传 overwrite: true`);
  }
  mkdirSync(dirname(localPath), { recursive: true });
  const started = Date.now();
  const read = await ptyReadFile(cover, remotePath, PTY_TRANSFER_LIMIT);
  if (read.exitCode !== 0) throw new Error(`DOWNLOAD_FAILED: 读取 ${remotePath} 失败（exit ${String(read.exitCode)}）`);
  const tempPath = `${localPath}.dsh-download-${process.pid}-${Date.now().toString(36)}`;
  writeFileSync(tempPath, read.buffer, { mode: 0o600 });
  const localHash = await sha256File(tempPath);
  const remoteHash = await ptyRemoteHash(cover, remotePath);
  audit(cover, { tool: 'remote_download', action: 'download', path: remotePath, bytes: read.buffer.length, verified: remoteHash === localHash, transport: 'pty' });
  if (remoteHash !== 'UNAVAILABLE' && remoteHash !== localHash) {
    rmSync(tempPath, { force: true });
    throw new Error(`DOWNLOAD_HASH_MISMATCH: 下载后本地 sha256 与远端不一致\nlocal: ${localHash}\nremote: ${remoteHash}`);
  }
  renameSync(tempPath, localPath);
  return {
    text: [
      'status: done',
      PTY_NOTE,
      `remote: ${remotePath}`,
      `local: ${localPath}`,
      `bytes: ${read.buffer.length}`,
      `sha256: ${localHash}`,
      `verified: ${remoteHash === 'UNAVAILABLE' ? 'unavailable（远端没有 sha256sum/shasum）' : 'yes'}`,
      `elapsed_ms: ${Date.now() - started}`,
    ].join('\n'),
  };
}

async function ptyReadFileTool(cover, args) {
  const remotePath = normalizeRemotePath(args.path);
  const limit =
    Number.isFinite(args.max_bytes) && args.max_bytes > 0 ? Math.min(Math.floor(args.max_bytes), 262144) : 131072;
  const read = await ptyReadFile(cover, remotePath, limit);
  if (read.exitCode !== 0 && !read.truncated) {
    throw new Error(`READ_FAILED: 读取 ${remotePath} 失败（exit ${String(read.exitCode)}）`);
  }
  const text = read.buffer.toString('utf8');
  if (text.includes('\0')) {
    return {
      text: [`path: ${remotePath}`, `bytes: ${read.buffer.length}`, 'binary: yes', PTY_NOTE, 'note: 二进制文件请用 remote_download 取回后本地处理。'].join('\n'),
    };
  }
  return {
    text: [
      `path: ${remotePath}`,
      PTY_NOTE,
      `bytes: ${read.buffer.length}`,
      `truncated: ${read.truncated ? 'yes' : 'no'}`,
      'content:',
      text.length === 0 ? '  (空文件)' : text.split('\n').map((line) => `  ${line}`).join('\n'),
    ].join('\n'),
  };
}

async function ptyWriteFileTool(ctx, cover, args, exec) {
  const remotePath = normalizeRemotePath(args.path);
  const content = typeof args.content === 'string' ? args.content : '';
  const bytes = Buffer.byteLength(content, 'utf8');
  if (bytes > MAX_TEXT_WRITE_BYTES) {
    throw new Error(`CONTENT_TOO_LARGE: ${bytes} 字节，上限 ${MAX_TEXT_WRITE_BYTES} 字节`);
  }
  await gateSensitiveWrite(ctx, exec, cover, 'remote_write_file', remotePath);
  const append = args.append === true;
  await ptyWriteFile(cover, remotePath, Buffer.from(content, 'utf8'), { append });
  if (typeof args.mode === 'string' && args.mode.trim().length > 0) {
    const mode = args.mode.trim();
    if (!/^[0-7]{3,4}$/u.test(mode)) throw new Error('BAD_MODE: mode 必须是 3-4 位八进制，例如 0644');
    await cover.run(`chmod ${mode} ${singleQuote(remotePath)}`, PTY_PROBE_TIMEOUT_MS);
  }
  audit(cover, { tool: 'remote_write_file', action: 'write', path: remotePath, bytes, append, transport: 'pty' });
  return { text: ['status: done', PTY_NOTE, `path: ${remotePath}`, `bytes: ${bytes}`, `append: ${append ? 'yes' : 'no'}`].join('\n') };
}

async function ptyExecTool(ctx, cover, args, exec) {
  await gateDangerousCommand(ctx, exec, args.command, 'remote_exec', cover, { checkTerminating: true });
  const timeout =
    Number.isFinite(args.timeout_ms) && args.timeout_ms > 0 ? Math.min(args.timeout_ms, 600000) : DEFAULT_TIMEOUT_MS;
  const script =
    typeof args.cwd === 'string' && args.cwd.length > 0 ? `cd ${singleQuote(args.cwd)} && ${args.command}` : args.command;
  const started = Date.now();
  const result = await ptyExec(cover, script, timeout);
  audit(cover, { tool: 'remote_exec', action: 'exec', cmd: script, exit: result.exitCode, status: result.status, ms: result.ms, transport: 'pty' });
  const clip = (value) => (value.length > 262144 ? `${value.slice(0, 262144)}\n[output truncated]` : value);
  return {
    text: [
      `status: ${result.status}`,
      PTY_NOTE,
      `exit_code: ${result.exitCode === null ? 'unknown' : result.exitCode}`,
      `elapsed_ms: ${result.ms}`,
      result.note === undefined ? '' : `note: ${result.note}`,
      'output (PTY, stdout+stderr merged):',
      clip(result.stdout).length === 0 ? '  (空)' : clip(result.stdout).split('\n').map((line) => `  ${line}`).join('\n'),
    ]
      .filter((line) => line !== '')
      .join('\n'),
  };
}

/**
 * 在同一个 socket 上执行一条远端命令：stdout 可以落本地文件（下载）或收进内存
 * （读文件 / 算哈希），stdin 可以来自本地文件（上传）。用 spawn 而不是 execFile，
 * 这样传输不设 maxBuffer 上限，也不会把整个文件读进插件内存。
 */
function execOverSocket(cover, script, options = {}) {
  const timeoutMs =
    Number.isFinite(options.timeoutMs) && options.timeoutMs > 0 ? Math.floor(options.timeoutMs) : TRANSFER_TIMEOUT_MS;
  const maxBytes = Number.isFinite(options.maxBytes) && options.maxBytes > 0 ? Math.floor(options.maxBytes) : 0;
  return new Promise((resolve, reject) => {
    sshConfigPrefix().then((prefix) => {
      const argv = sshSocketArgv(prefix, cover, options.extra ?? []);
      const child = spawn('ssh', [...argv, `sh -c ${singleQuote(script)}`], { stdio: ['pipe', 'pipe', 'pipe'] });
      const chunks = [];
      const errChunks = [];
      const outStream = options.stdoutPath === undefined ? undefined : createWriteStream(options.stdoutPath);
      let bytes = 0;
      let truncated = false;
      let settled = false;
      let childDone = false;
      let outDone = outStream === undefined;
      let exitCode = null;
      let exitSignal = null;
      let inputStream;
      const timer = setTimeout(() => fail(new Error(`TRANSFER_TIMEOUT: 超过 ${timeoutMs} ms 未完成`)), timeoutMs);

      function finish() {
        if (settled || !childDone || !outDone) return;
        settled = true;
        clearTimeout(timer);
        if (inputStream !== undefined) inputStream.destroy();
        resolve({
          code: exitCode,
          signal: exitSignal,
          bytes,
          truncated,
          stdout: Buffer.concat(chunks).toString('utf8'),
          stderr: Buffer.concat(errChunks).toString('utf8'),
        });
      }

      function fail(error) {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (inputStream !== undefined) inputStream.destroy();
        try {
          child.kill('SIGKILL');
        } catch {
          /* 进程可能已经退出 */
        }
        if (outStream !== undefined) outStream.destroy();
        reject(error);
      }

      child.on('error', (error) => {
        fail(new Error(`SSH_CLIENT_FAILED: 无法执行 ssh（${String(error?.message ?? error)}）`));
      });
      child.stdout.on('data', (chunk) => {
        bytes += chunk.length;
        // 落文件时由 pipe 负责写盘（带背压），这里只计数
        if (outStream !== undefined) return;
        if (maxBytes > 0 && bytes > maxBytes) {
          truncated = true;
          chunks.push(chunk.subarray(0, Math.max(0, maxBytes - (bytes - chunk.length))));
          try {
            child.kill('SIGKILL');
          } catch {
            /* 已经退出 */
          }
          return;
        }
        chunks.push(chunk);
      });
      if (outStream !== undefined) {
        outStream.on('error', (error) => fail(new Error(`LOCAL_WRITE_FAILED: ${String(error?.message ?? error)}`)));
        outStream.on('close', () => {
          outDone = true;
          finish();
        });
        child.stdout.pipe(outStream, { end: true });
      }
      child.stderr.on('data', (chunk) => {
        if (errChunks.reduce((sum, part) => sum + part.length, 0) > 16384) return;
        errChunks.push(chunk);
      });
      child.on('close', (code, signal) => {
        exitCode = typeof code === 'number' ? code : null;
        exitSignal = signal ?? null;
        childDone = true;
        finish();
      });
      child.stdin.on('error', () => {
        /* 远端提前退出时写 stdin 会 EPIPE，结果由退出码说明 */
      });
      if (options.stdinPath !== undefined) {
        inputStream = createReadStream(options.stdinPath);
        inputStream.on('error', (error) => fail(new Error(`LOCAL_READ_FAILED: ${String(error?.message ?? error)}`)));
        inputStream.pipe(child.stdin);
      } else {
        child.stdin.end(options.stdinText === undefined ? '' : String(options.stdinText));
      }
    }, reject);
  });
}

/** 先占一个空闲端口再让 ssh 监听：ssh 不会告诉我们它选了哪个端口。 */
function reserveFreePort() {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.unref();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = typeof address === 'object' && address !== null ? address.port : 0;
      server.close(() => resolve(port));
    });
  });
}

function portAccepts(port, timeoutMs = 250) {
  return new Promise((resolve) => {
    const socket = createConnection({ host: '127.0.0.1', port });
    const done = (value) => {
      socket.removeAllListeners();
      socket.destroy();
      resolve(value);
    };
    socket.setTimeout(timeoutMs);
    socket.once('connect', () => done(true));
    socket.once('timeout', () => done(false));
    socket.once('error', () => done(false));
  });
}

/**
 * 向 master 请求取消一条转发（`-O cancel`）。master 已退出时静默失败：
 * 那种情况下隧道已经随连接一起消失，不需要再清理。
 */
async function cancelForward(cover, spec, flag = '-L') {
  const prefix = await sshConfigPrefix();
  const argv = sshSocketArgv(prefix, cover, ['-O', 'cancel', flag, spec]);
  await new Promise((resolve) => {
    execFile('ssh', argv, { timeout: 8000 }, () => resolve());
  });
}

/**
 * `ssh -N -L 127.0.0.1:<local>:<remoteHost>:<remotePort>`，绑定只到回环地址：
 * 转发端口不出本机，局域网里其他机器连不上。
 *
 * 注意多路复用语义：-S 指向已有 master 时，ssh 客户端只是向 master 发一个
 * forwarding 请求，请求成功后**客户端就以 0 退出**，隧道由 master 持有。
 * 所以成败只能看「端口是否开始监听」，不能看子进程还活着；停止要用
 * `-O cancel`（只 kill 客户端不会关掉 master 上的监听）。
 */
/**
 * 转发规格：-L 把本地端口指到远端，-D 在本地开一个 SOCKS5，两者的 cancel 标记必须
 * 与建立时一致（`ssh -O cancel -L ...` 只能取消 -L 开出来的规则）。
 */
function forwardSpec(kind, { localPort, remoteHost, remotePort, localHost }) {
  if (kind === 'D') return { flag: '-D', spec: `127.0.0.1:${localPort}` };
  if (kind === 'R') return { flag: '-R', spec: `127.0.0.1:${remotePort}:${localHost ?? '127.0.0.1'}:${localPort}` };
  return { flag: '-L', spec: `127.0.0.1:${localPort}:${remoteHost}:${remotePort}` };
}

/**
 * 远端端口是否在监听：-R 的监听端在远端，本地 portAccepts 看不到它。
 * 用 bash 的 /dev/tcp 连一下是最轻的探测；没有 bash 时返回 undefined 表示「无法确认」。
 */
function remotePortProbeScript(port) {
  return `if command -v bash >/dev/null 2>&1; then timeout 3 bash -c "exec 3<>/dev/tcp/127.0.0.1/${port}" 2>/dev/null && echo LISTEN || echo CLOSED; else echo UNKNOWN; fi`;
}

/** @returns {Promise<boolean | undefined>} true=在听，false=没听，undefined=远端无法确认。 */
async function remotePortListening(cover, port) {
  try {
    const result = await execOverSocket(cover, remotePortProbeScript(port), { timeoutMs: 6000 });
    const text = String(result?.stdout ?? '');
    if (text.includes('LISTEN')) return true;
    if (text.includes('CLOSED')) return false;
    return undefined;
  } catch {
    return undefined;
  }
}

/**
 * 注册面板路由。apply 早于 webServer 服务就绪，同步 `ctx.get` 会拿到 undefined，
 * 所以用 ctx.inject 等依赖到位再注册；没有 webServer 的部署（headless/TUI）自然不注册。
 */
function registerStatusRoute(ctx) {
  if (typeof ctx.inject !== 'function') return applyPanelRoutes(ctx);
  let dispose = () => {};
  const off = ctx.inject(['webServer'], (scoped) => {
    dispose = applyPanelRoutes(scoped);
  });
  return () => {
    try {
      dispose();
    } catch {
      /* 已随 webServer 卸载 */
    }
    try {
      if (typeof off === 'function') off();
    } catch {
      /* 同上 */
    }
  };
}

/* ─────────────── 主机健康快照（只读、一次性采集） ─────────────── */

/**
 * 一次 ssh 拿完：uptime、负载、核数、内存、根文件系统。只用 /proc 与 df，
 * 不装包、不留常驻进程。字段缺失时输出 0，由展示层说明「读不到」。
 */
const METRICS_SCRIPT = `
printf 'uptime=%s\\n' "$(cut -d. -f1 /proc/uptime 2>/dev/null || echo 0)"
printf 'load=%s\\n' "$(cut -d' ' -f1-3 /proc/loadavg 2>/dev/null || echo '')"
printf 'cpu=%s\\n' "$(getconf _NPROCESSORS_ONLN 2>/dev/null || nproc 2>/dev/null || echo 0)"
printf 'mem=%s\\n' "$(awk '/^MemTotal:/{t=$2} /^MemAvailable:/{a=$2} END{print t+0, a+0}' /proc/meminfo 2>/dev/null || echo '0 0')"
printf 'disk=%s\\n' "$(df -Pk / 2>/dev/null | awk 'NR==2{print $2+0, $3+0}')"
`;

/** 解析 METRICS_SCRIPT 的 `key=value` 输出；缺字段返回 0 而不是 NaN。 */
function parseMetrics(output) {
  const values = {};
  for (const line of String(output ?? '').split('\n')) {
    const at = line.indexOf('=');
    if (at <= 0) continue;
    values[line.slice(0, at).trim()] = line.slice(at + 1).trim();
  }
  const numbers = (text) => String(text ?? '').split(/\s+/u).filter(Boolean).map(Number).filter(Number.isFinite);
  const load = numbers(values.load);
  const mem = numbers(values.mem);
  const disk = numbers(values.disk);
  return {
    uptimeSeconds: numbers(values.uptime)[0] ?? 0,
    cpu: numbers(values.cpu)[0] ?? 0,
    load1: load[0] ?? 0,
    load5: load[1] ?? 0,
    load15: load[2] ?? 0,
    memTotalKiB: mem[0] ?? 0,
    memAvailableKiB: mem[1] ?? 0,
    diskTotalKiB: disk[0] ?? 0,
    diskUsedKiB: disk[1] ?? 0,
  };
}

function humanDuration(totalSeconds) {
  const seconds = Math.max(0, Math.floor(Number(totalSeconds) || 0));
  const days = Math.floor(seconds / 86400);
  const hours = Math.floor((seconds % 86400) / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  if (days > 0) return `${String(days)} 天 ${String(hours)} 小时`;
  if (hours > 0) return `${String(hours)} 小时 ${String(minutes)} 分`;
  return `${String(minutes)} 分`;
}

function humanGiB(kib) {
  return `${(Number(kib) / 1024 / 1024).toFixed(1)} GiB`;
}

/** 把快照变成面板/对话里能读的几行；百分比由同一组数字算出来，不重复输入。 */
function formatMetrics(metrics) {
  const memUsed = Math.max(0, metrics.memTotalKiB - metrics.memAvailableKiB);
  const memPct = metrics.memTotalKiB > 0 ? Math.round((memUsed / metrics.memTotalKiB) * 100) : null;
  const diskPct = metrics.diskTotalKiB > 0 ? Math.round((metrics.diskUsedKiB / metrics.diskTotalKiB) * 100) : null;
  const loadPerCore = metrics.cpu > 0 ? (metrics.load1 / metrics.cpu).toFixed(2) : null;
  return [
    'status: ok',
    `uptime: ${humanDuration(metrics.uptimeSeconds)}`,
    `load: ${metrics.load1.toFixed(2)} / ${metrics.load5.toFixed(2)} / ${metrics.load15.toFixed(2)}（${String(metrics.cpu)} 核${loadPerCore === null ? '' : `，1 分钟负载 ${loadPerCore} / 核`}）`,
    metrics.memTotalKiB > 0
      ? `memory: 已用 ${humanGiB(memUsed)} / ${humanGiB(metrics.memTotalKiB)}（${String(memPct)}%）`
      : 'memory: 读不到 /proc/meminfo',
    metrics.diskTotalKiB > 0
      ? `disk /: 已用 ${humanGiB(metrics.diskUsedKiB)} / ${humanGiB(metrics.diskTotalKiB)}（${String(diskPct)}%）`
      : 'disk /: 读不到 df 输出',
  ].join('\n');
}

async function startForward(cover, { localPort, remoteHost, remotePort, localHost, kind = 'L' }) {
  // -R 的监听端在远端，本地不需要监听端口；-L/-D 才需要
  const listenPort = kind === 'R'
    ? remotePort
    : Number.isFinite(localPort) && localPort > 0
      ? Math.floor(localPort)
      : await reserveFreePort();
  if (kind !== 'R' && listenPort > 65535) throw new Error('BAD_PORT: local_port 超出 1-65535');
  const prefix = await sshConfigPrefix();
  const { flag, spec } = forwardSpec(kind, { localPort: listenPort, remoteHost, remotePort, localHost });
  const argv = sshSocketArgv(prefix, cover, ['-N', '-o', 'ExitOnForwardFailure=yes', flag, spec]);
  const child = spawn('ssh', argv, { stdio: ['ignore', 'pipe', 'pipe'] });
  const errChunks = [];
  child.stderr.on('data', (chunk) => {
    if (errChunks.length < 40) errChunks.push(chunk);
  });
  let exit = null;
  const exitPromise = new Promise((resolve) => {
    child.once('close', (code, signal) => {
      exit = { code, signal };
      resolve();
    });
  });
  child.once('error', (error) => {
    exit = { code: null, signal: null, message: String(error?.message ?? error) };
  });
  const deadline = Date.now() + FORWARD_READY_TIMEOUT_MS;
  let ready = false;
  let remoteUnverified = false;
  while (Date.now() < deadline) {
    if (kind === 'R') {
      const listening = await remotePortListening(cover, remotePort);
      if (listening === true) {
        ready = true;
        break;
      }
      if (listening === undefined) {
        // 远端没有 bash：等一小会儿就当成功，但结果里要说明没验证
        remoteUnverified = true;
        ready = true;
        break;
      }
    } else if (await portAccepts(listenPort)) {
      ready = true;
      break;
    }
    // 非零退出说明请求被拒（端口占用、隧道禁止等），不必再等
    if (exit !== null && exit.code !== 0) break;
    await sleep(50);
  }
  if (!ready) {
    try {
      child.kill('SIGTERM');
    } catch {
      /* 已经退出 */
    }
    await cancelForward(cover, spec);
    const detail = Buffer.concat(errChunks).toString('utf8').trim();
    const suffix = detail.length === 0 ? '' : ` ssh 输出：${detail.slice(0, 800)}`;
    if (exit !== null && exit.code !== 0) {
      throw new Error(
        `FORWARD_FAILED: ssh 拒绝了转发请求（退出码 ${String(exit.code)}${exit.message === undefined ? '' : `，${exit.message}`}）。${suffix}`,
      );
    }
    const where = kind === 'R' ? `远端端口 ${String(remotePort)}` : `本地端口 ${listenPort}`;
    throw new Error(`FORWARD_TIMEOUT: ${FORWARD_READY_TIMEOUT_MS} ms 内${where}没有开始监听。${suffix}`);
  }
  S.forwardSeq += 1;
  const id = `fwd-${S.forwardSeq}`;
  const info = {
    id,
    kind,
    flag,
    listenPort,
    remoteHost,
    remotePort,
    localHost,
    remoteUnverified,
    spec,
    pid: child.pid,
    cover,
    coverPid: cover.pid,
    host: cover.host,
    child,
    exitPromise,
    createdAt: Date.now(),
  };
  S.forwards.set(id, info);
  child.once('close', () => {
    // 客户端退出不代表隧道没了（mux 模式下隧道在 master 上），登记表由 stop 维护
    if (S.forwards.get(id) === info) info.clientExited = true;
  });
  return info;
}

/** 停止一条转发：先让 master 取消监听，再回收可能还活着的客户端进程。 */
async function stopForward(info) {
  await cancelForward(info.cover, info.spec, info.flag);
  try {
    if (info.child.exitCode === null) info.child.kill('SIGTERM');
  } catch {
    /* 已经退出 */
  }
  await Promise.race([info.exitPromise, sleep(1500)]);
  try {
    if (info.child.exitCode === null) info.child.kill('SIGKILL');
  } catch {
    /* 已经退出 */
  }
  if (S.forwards.get(info.id) === info) S.forwards.delete(info.id);
  if (info.kind === 'R') {
    // 远端端口不受本机控制，取消后要回远端确认一次；确认不了就不宣称已关闭
    const listening = await remotePortListening(info.cover, info.remotePort);
    return { closed: listening === false, unverified: listening === undefined };
  }
  return { closed: !(await portAccepts(info.listenPort, 300)) };
}

/** 终端结束/关闭时把它名下的转发全部停掉，避免留下还在监听的本机端口。 */
function killForwardsFor(cover) {
  const mine = [...S.forwards.values()].filter((info) => cover === undefined || info.coverPid === cover.pid);
  for (const info of mine) {
    S.forwards.delete(info.id);
    try {
      if (info.child.exitCode === null) info.child.kill('SIGTERM');
    } catch {
      /* 已经退出 */
    }
    void cancelForward(info.cover, info.spec, info.flag);
    debug(`forward stopped with console ${String(info.coverPid)}: ${info.id} 127.0.0.1:${info.listenPort}`);
  }
}

function cleanupRendezvous(cover) {
  try {
    for (const file of readdirSync(SESS_DIR)) {
      if (!file.endsWith('.json')) continue;
      const full = join(SESS_DIR, file);
      try {
        const data = JSON.parse(readFileSync(full, 'utf8'));
        if (String(data.pid) === String(cover.pid)) rmSync(full, { force: true });
      } catch {
        /* ignore */
      }
    }
  } catch {
    /* ignore */
  }
  if (cover.socket !== undefined) {
    try {
      rmSync(cover.socket, { force: true });
    } catch {
      /* ignore */
    }
  }
}

/** 从包装器写的 rendezvous 文件里补齐 host / socket。 */
function hydrate(cover) {
  try {
    for (const file of readdirSync(SESS_DIR)) {
      if (!file.endsWith('.json')) continue;
      const full = join(SESS_DIR, file);
      try {
        const data = JSON.parse(readFileSync(full, 'utf8'));
        if (String(data.pid) !== String(cover.pid)) continue;
        cover.host = String(data.host ?? '');
        cover.socket = String(data.socket ?? '');
        cover.user = String(data.user ?? '');
        cover.port = String(data.port ?? '');
        // 识别出主机后把日志改成可读名（内容连续，不拆文件）
        const target = join(LOG_DIR, `${shortId(cover.host, cover.pid)}.jsonl`);
        if (target !== cover.logPath) {
          try {
            if (existsSync(cover.logPath) && !existsSync(target)) renameSync(cover.logPath, target);
          } catch {
            /* 改名失败就继续用旧名，事件不会丢 */
          }
          cover.logPath = target;
        }
        return true;
      } catch {
        /* ignore */
      }
    }
  } catch {
    /* ignore */
  }
  return false;
}

const HOSTS_FILE = join(RC_DIR, 'hosts.tsv');

/**
 * 登录成功时把远端记进 hosts.tsv，供「SSH 远程」下拉下次直接列出。
 * 不能只靠包装器退出时保存：关标签会直接杀掉进程树，包装器来不及执行。
 */
function rememberHost(cover) {
  const host = String(cover.host ?? '').trim();
  if (host.length === 0) return;
  const user = String(cover.user ?? '').trim();
  const port = String(cover.port ?? '').trim();
  const line = `${host}\t${user}\t${port}`;
  let text = '';
  try {
    text = readFileSync(HOSTS_FILE, 'utf8');
  } catch {
    text = '';
  }
  const rows = text.split('\n').filter((row) => row.trim().length > 0);
  let found = false;
  let changed = false;
  for (let index = 0; index < rows.length; index += 1) {
    const fields = rows[index].split('\t');
    if (fields[0] !== host) continue;
    found = true;
    if (fields[1] === undefined || fields[1].length === 0) {
      if (user.length > 0) {
        rows[index] = line;
        changed = true;
      }
    }
    break;
  }
  if (!found) {
    rows.push(line);
    changed = true;
  }
  if (!changed) return;
  try {
    writeFileSync(HOSTS_FILE, `${rows.join('\n')}\n`, { mode: 0o600 });
    debug(`remembered host ${host}${user ? ` user=${user}` : ''}${port ? ` port=${port}` : ''}`);
  } catch (error) {
    debug(`remember host failed for ${host}: ${String(error?.message ?? error)}`);
  }
}

function newestConsole(sessionIdFilter) {
  let best;
  for (const cover of S.consoles.values()) {
    if (cover.ended) continue;
    if (sessionIdFilter !== undefined && cover.sessionId !== sessionIdFilter) continue;
    if (best === undefined || cover.createdAt > best.createdAt) best = cover;
  }
  return best;
}

function findConsole(pid) {
  return S.consoles.get(String(pid));
}

function killConsole(cover, reason) {
  try {
    debug(`kill console pid=${cover.pid} reason=${reason}`);
    void cover.handle.terminate().catch(() => {});
  } catch (error) {
    debug(`terminate failed pid=${cover.pid}: ${String(error?.message ?? error)}`);
  }
  if (cover.socket !== undefined && cover.socket.length > 0) {
    const host = cover.host;
    const socket = cover.socket;
    void sshConfigPrefix()
      .then((prefix) => {
        const args = [...prefix, '-O', 'exit', '-S', socket];
        if (host !== undefined && host.length > 0) args.push(host);
        execFile('ssh', args, { timeout: 5000 }, () => {});
      })
      .catch(() => {});
  }
  setTimeout(() => cleanupRendezvous(cover), 300).unref?.();
  writeEvent(cover, { t: Date.now(), k: 'mk', kind: 'closed', reason });
  // settled 可能先于这条 closed 事件执行，这里再删一次，确保会话结束后不残留
  setTimeout(() => cover.deleteLog(), 800).unref?.();
}

/* ───────────────────────── 服务包装 ───────────────────────── */

function wrapSpawnTerminal(ctx) {
  const subprocess = ctx.subprocess;
  if (subprocess.spawnTerminal?.__dshRc === true) {
    debug('spawnTerminal already wrapped, reuse');
    S.wrappers.spawnTerminal = subprocess.spawnTerminal;
    return;
  }
  const original = subprocess.spawnTerminal;
  const patched = async function spawnTerminalRc(spec) {
    const handle = await original.call(this, spec);
    const argv = Array.isArray(spec.argv) ? spec.argv : [];
    const base = basename(String(argv[0] ?? ''));
    // Windows 下启动器是 `node dsh-ssh.mjs ...`，靠 argv 里的脚本路径识别
    const isConsole =
      base === 'dsh-ssh' ||
      base.startsWith('dsh-ssh-') ||
      argv.some((part) => typeof part === 'string' && /[\\/]dsh-ssh\.mjs$/u.test(part));
    if (!isConsole) return handle;
    const cover = new Console(String(handle.pid), handle, new PassThrough(), spec);
    cover.sessionId = spec.env?.DSH_SESSION_ID;
    S.consoles.set(cover.pid, cover);
    writeEvent(cover, { t: Date.now(), k: 'mk', kind: 'spawn', argv: spec.argv, cwd: spec.cwd });
    audit(cover, { tool: 'session', action: 'spawn' });
    debug(`console spawned pid=${cover.pid} session=${String(cover.sessionId)}`);
    try {
      attachHandle(cover);
    } catch (error) {
      debug(`attach failed: ${String(error?.message ?? error)}`);
      return handle;
    }
    void bindTerminalId(ctx, cover);
    return new Proxy(handle, {
      get(target, property, receiver) {
        if (property === 'output') return cover.tee;
        const value = Reflect.get(target, property, receiver);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
  };
  patched.__dshRc = true;
  subprocess.spawnTerminal = patched;
  S.wrappers.spawnTerminal = patched;
  debug('spawnTerminal wrapped');
}

/** 终端 controller 的 shell 列表里追加我们的包装器（无需改 profile 配置）。 */
function wrapShells(ctx) {
  const controller = ctx.terminalController;
  if (controller.shells?.__dshRc === true) {
    debug('shells already wrapped, reuse');
    S.wrappers.shells = controller.shells;
    return;
  }
  const original = controller.shells.bind(controller);
  const patched = async function shellsRc(agent, signal) {
    const list = await original(agent, signal);
    if (!existsSync(WRAPPER)) return list;
    const extras = [];
    const targets = directTargetSpecs();
    const launchers = ensureHostLaunchers(discoverHosts(), targets);
    for (const launcher of launchers) {
      if (list.some((entry) => entry.path === launcher.path)) continue;
      extras.push({ path: launcher.path, name: launcher.name, args: launcher.args ?? [] });
    }
    const fresh = ensureNewSessionLauncher();
    if (fresh !== undefined && !list.some((entry) => entry.path === fresh.path)) {
      extras.push({ path: fresh.path, name: fresh.name, args: fresh.args ?? [] });
    }
    return [...list, ...extras];
  };
  patched.__dshRc = true;
  controller.shells = patched;
  S.wrappers.shells = patched;
  debug('shells wrapped');
}

/** 跟踪窗口持有关系：最后一个 hold 消失后宽限，然后杀 console。 */
function wrapRetain(ctx) {
  const controller = ctx.terminalController;
  if (controller.retain?.__dshRc === true) {
    debug('retain already wrapped, reuse');
    S.wrappers.retain = controller.retain;
    return;
  }
  const original = controller.retain.bind(controller);
  const patched = function retainRc(sessionId, id, signal) {
    if (signal !== undefined) addHolder(id, signal);
    return original(sessionId, id, signal);
  };
  patched.__dshRc = true;
  controller.retain = patched;
  S.wrappers.retain = patched;
  debug('retain wrapped');
}

function addHolder(terminalId, signal) {
  const key = String(terminalId);
  let set = S.holders.get(key);
  if (set === undefined) {
    set = new Set();
    S.holders.set(key, set);
  }
  set.add(signal);
  const clearGrace = () => {
    const timer = S.graceTimers.get(key);
    if (timer !== undefined) {
      clearTimeout(timer);
      S.graceTimers.delete(key);
      debug(`grace cancelled for terminal ${key}`);
    }
  };
  clearGrace();
  signal.addEventListener(
    'abort',
    () => {
      set.delete(signal);
      if (set.size > 0) return;
      debug(`last holder gone for terminal ${key}, grace ${CLOSE_GRACE_MS}ms`);
      const timer = setTimeout(() => {
        S.graceTimers.delete(key);
        const pid = S.idToPid.get(key);
        const cover = pid === undefined ? undefined : findConsole(pid);
        if (cover === undefined || cover.ended) {
          debug(`grace fired but console gone: ${key}`);
          return;
        }
        debug(`grace fired, closing pid=${cover.pid} (all windows gone)`);
        killConsole(cover, 'no-window');
      }, CLOSE_GRACE_MS);
      timer.unref?.();
      S.graceTimers.set(key, timer);
    },
    { once: true },
  );
}

async function bindTerminalId(ctx, cover) {
  if (cover.sessionId === undefined) return;
  for (let attempt = 0; attempt < 40 && !cover.ended; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 100));
    try {
      const list = ctx.terminalController.list(cover.sessionId);
      for (const info of list) {
        const shellPath = String(info.shell?.path ?? '');
        const isOurs = shellPath === WRAPPER || basename(shellPath).startsWith('dsh-ssh-');
        if (!isOurs) continue;
        if (S.idToPid.has(String(info.id))) continue;
        S.idToPid.set(String(info.id), cover.pid);
        cover.terminalId = info.id;
        debug(`bound terminal ${String(info.id)} -> pid ${cover.pid}`);
        return;
      }
    } catch (error) {
      debug(`list failed: ${String(error?.message ?? error)}`);
      return;
    }
  }
}

/* ───────────────────────── 工具 ───────────────────────── */

function toolOutput() {
  return {
    schema: {
      type: 'object',
      additionalProperties: false,
      properties: { text: { type: 'string', required: true } },
    },
    render: (_args, value) => [{ type: 'text', text: value.text }],
  };
}

/**
 * 会话归属校验（防越权）：工具只能操作**调用方会话自己**打开的终端。
 *  - 终端归属：spawn 时从 `spec.env.DSH_SESSION_ID` 记到 `cover.sessionId`；
 *  - 调用方：工具执行上下文里的 `exec.agent.id`（Agent 身份就是 SessionId）。
 * 两边任一为空时无法判定（老版本 DSH、插件自测、手动登记的 console），此时退回旧行为；
 * 两边都有值就必须相等。否则同一宿主进程里的任何会话都能读别人的屏幕、执行命令、
 * 传文件——这正是之前实测发生过的越权。
 */
function currentSessionId(exec) {
  // Agent.id 就是 SessionId（官方 terminal controller 也是用它写 DSH_SESSION_ID），
  // 兜底再读一次 session.header.id，避免某个 DSH 版本只暴露后者。
  const agent = exec?.agent;
  const id = agent?.id ?? agent?.session?.header?.id;
  return typeof id === 'string' && id.length > 0 ? id : undefined;
}

function sessionMismatch(cover, sessionId) {
  if (sessionId === undefined || cover?.sessionId === undefined) return false;
  return String(cover.sessionId) !== sessionId;
}

/**
 * 当前会话能看到的终端：自己的那些；归属未知的（没有 `DSH_SESSION_ID`）只在调用方会话
 * 也未知时才列出来——宁可少给，也不能把别的会话的终端混进来。
 */
function consolesForSession(sessionId) {
  const all = [...S.consoles.values()];
  if (sessionId === undefined) return all;
  return all.filter((cover) => cover.sessionId !== undefined && String(cover.sessionId) === sessionId);
}

function requireConsole(args, exec) {
  const sessionId = currentSessionId(exec);
  if (args.console_pid !== undefined && args.console_pid !== '') {
    const cover = findConsole(args.console_pid);
    if (cover === undefined) throw new Error(`CONSOLE_NOT_FOUND: pid ${args.console_pid} 不存在`);
    if (sessionMismatch(cover, sessionId)) {
      debug(`console pid=${cover.pid} belongs to another session, denied for ${String(sessionId)}`);
      throw new Error(
        `CONSOLE_FORBIDDEN: 终端 ${args.console_pid} 不是当前会话打开的，工具只能操作本会话自己的终端。` +
          '请在本会话的右侧栏「新建终端」里打开 SSH 终端并登录；省略 console_pid 会自动选本会话最新的终端。',
      );
    }
    return cover;
  }
  const cover = newestConsole(sessionId);
  if (cover === undefined) {
    const anyAlive = [...S.consoles.values()].some((entry) => !entry.ended);
    throw new Error(
      anyAlive && sessionId !== undefined
        ? 'NO_CONSOLE: 本会话还没有 ssh 终端（其它会话的终端不能借用）。请在本会话的右侧栏「新建终端」里选择「dsh-ssh 远程」'
        : 'NO_CONSOLE: 还没有 ssh 终端。请在右侧栏「新建终端」里选择「dsh-ssh 远程」',
    );
  }
  return cover;
}


/* ─────────────── 通道选路引导：系统提示（层 1）+ 结果纠正（层 3） ─────────────── */

/**
 * 模型不是不会用 PTY，而是没有判据、而且 PTY 的输出更难解析，于是它默认躲到带外通道。
 * 这里把判据写进系统提示：只在真有存活终端时注入（没终端返回空串，不白占 prompt 预算）。
 * order 紧挨 DSH 自带的 TOOL_PTY(1700)——同一个话题放在一起。
 */
const ROUTING_SECTION_NAME = 'dsh-remote-console/routing';
const ROUTING_SECTION_ORDER = 1750;

function routingPromptText() {
  const live = [...S.consoles.values()].filter((cover) => !cover.ended);
  if (live.length === 0) return '';
  const hosts = [...new Set(live.map((cover) => String(cover.host ?? '')).filter((host) => host.length > 0))];
  const names = hosts.slice(0, 3).join('、');
  return [
    '## SSH 远程终端（已连接）',
    `${names.length > 0 ? `当前远端：${names}。` : ''}侧栏那个终端就是用户正在看的同一个终端，在它里面执行是预期用法，不算打扰。`,
    '- 用户应该看到 / 需要 tty / 会交互 / 可能要输密码 / 危险命令 → `remote_run`（可见通道）',
    '- 只要结果、纯数据采集、输出很长要解析 → `remote_exec`（带外通道：不进窗口，原生 stdout/stderr 与退出码）',
    '- 不确定时默认 `remote_run`；用户明确说「别刷屏 / 悄悄跑」再改用 `remote_exec`',
    '- 先 `remote_status` 确认终端与通道；没有终端时不要假装有，请在侧栏新建',
  ].join('\n');
}

/** 注册系统提示 section。systemPrompt 不是本插件的硬依赖：没有该服务的部署静默跳过。 */
function wireRoutingGuidance(ctx) {
  const register = (scope) => {
    const systemPrompt = typeof scope?.get === 'function' ? scope.get('systemPrompt') : scope?.systemPrompt;
    if (systemPrompt === undefined || typeof systemPrompt.section !== 'function') return;
    const make = () =>
      systemPrompt.section({
        name: ROUTING_SECTION_NAME,
        order: ROUTING_SECTION_ORDER,
        text: routingPromptText,
        interpolate: false,
      });
    if (typeof scope.effect !== 'function') {
      make();
      debug('routing section registered (no effect scope)');
      return;
    }
    scope.effect(make, 'remote-console.prompt.routing');
    debug('routing section registered');
  };
  try {
    if (typeof ctx.inject === 'function') ctx.inject(['systemPrompt'], register);
    else register(ctx);
  } catch (error) {
    debug(`routing prompt not registered: ${String(error?.message ?? error)}`);
  }
}

/** remote_run 输出大且是纯数据时，结果末尾提一句下次走带外通道（不改变本次行为）。 */
const RUN_OUTPUT_HINT_CHARS = 8192;

function runOutputHint(stdout) {
  if (typeof stdout !== 'string' || stdout.length <= RUN_OUTPUT_HINT_CHARS) return '';
  return '\n\nhint: 这段输出比较大且像纯数据。这类采集下次用 `remote_exec` 更干净：不进用户窗口，stdout/stderr 原生分离，退出码可靠。';
}

/**
 * remote_exec 撞上「需要 tty / 交互输入」时直接指向 remote_run。
 * 只匹配明确的报错句式，不做命令名黑名单——脚本里的 sudo -n、apt-get -y 是合法用法。
 */
const TTY_REQUIRED_RE =
  /not a tty|no tty present|a terminal is required|a password is required|inappropriate ioctl|requires? a tty|must be run from a terminal|sudo: a terminal is required/i;

function ttyHint(stderr, exitCode) {
  if (exitCode === 0 || exitCode === null) return '';
  if (!TTY_REQUIRED_RE.test(String(stderr ?? ''))) return '';
  return '\n\nhint: 这条命令需要 tty 或交互输入（密码/确认）。改用 `remote_run`：它跑在用户看得见的同一个终端里，可以让用户自己输密码。';
}

/** remote_status 顶部一行通道摘要 + 选路提示，模型第一次调用就能读到。 */
function statusGuide(covers) {
  const socketCount = covers.filter((cover) => hasSocket(cover)).length;
  const channel =
    socketCount > 0
      ? `socket（${socketCount}/${covers.length} 个终端有 ControlMaster：带外执行/传输/转发可用）`
      : 'pty（没有 ControlMaster：remote_exec/传输会走终端窗口，单文件 ≤1 MiB）';
  return [
    `channel: ${channel}`,
    'routing: 用户应该看到 / 需要 tty / 要交互 → remote_run；只要结果、纯数据采集 → remote_exec。',
  ].join('\n');
}

function forwardLines(cover) {
  const mine = [...S.forwards.values()].filter((info) => info.coverPid === cover.pid);
  if (mine.length === 0) return ['forwards: 0'];
  return [
    `forwards: ${mine.length}`,
    ...mine.map((info) => `  ${info.id}: 127.0.0.1:${info.listenPort} -> ${info.remoteHost}:${info.remotePort}`),
  ];
}

function statusOf(cover) {
  hydrate(cover);
  const tail = cover.screen(6);
  return [
    `pid: ${cover.pid}`,
    `host: ${cover.host ?? '(未连接)'}`,
    `socket: ${cover.socket ?? '-'}`,
    `transport: ${transportOf(cover)}`,
    `state: ${cover.ended ? 'exited' : cover.pending !== null ? 'running' : 'idle'}`,
    `bytes: ${cover.bytes}`,
    `log: ${logFileFor(cover)}`,
    `audit: ${AUDIT_FILE} (${auditSize()} bytes，跨会话保留)`,
    ...forwardLines(cover),
    `last:`,
    tail.length === 0 ? '  (无输出)' : tail.split('\n').map((line) => `  ${line}`).join('\n'),
  ].join('\n');
}

function applyTools(ctx) {
  const tools = ctx.get('tools');
  if (tools === undefined) {
    debug('tools service missing, skip tool registration');
    return;
  }
  const defs = [
    {
      name: 'remote_status',
      description:
        'List remote-control consoles captured by this plugin: pid, host, socket, state, byte count, log path and the last screen lines. Use it first to learn whether a console exists and whether the user has finished logging in.',
      parameters: {
        console_pid: { type: 'string', description: 'Optional console pid; omit to show every live console.' },
        all: { type: 'boolean', description: 'Include terminals that already exited (default false).' },
      },
      async execute(args, exec) {
        // 只列本会话的终端：别的会话的屏幕内容/日志路径不能出现在这里
        const every = consolesForSession(currentSessionId(exec));
        const covers = args.all === true ? every : every.filter((cover) => !cover.ended);
        if (covers.length === 0) {
          return {
            text:
              every.length > 0
                ? `NO_LIVE_CONSOLE: 没有存活的 ssh 终端（历史 ${every.length} 个已退出）。请在右侧栏「新建终端」里选择「dsh-ssh 远程」重新登录。`
                : 'NO_CONSOLE: 还没有 ssh 终端。请在右侧栏「新建终端」里选择「dsh-ssh 远程」，选远端并完成登录。',
          };
        }
        const selected =
          args.console_pid !== undefined && args.console_pid !== ''
            ? covers.filter((cover) => cover.pid === String(args.console_pid))
            : covers;
        const guide = statusGuide(covers);
        return {
          text: selected.length === 0 ? guide : `${guide}\n\n---\n\n${selected.map(statusOf).join('\n\n---\n\n')}`,
        };
      },
    },
    {
      name: 'remote_run',
      description:
        "Visible channel — this is the SAME terminal the user is watching in the sidebar, and running commands in it is the expected, non-intrusive way to work together. Choose remote_run when the user should see what happens (progress, installs, diffs), the command needs a tty or interaction (sudo/password, vim, less, top, nested ssh, REPLs), a dangerous command should be visibly approved, or shell state (cd/export) must persist between calls. Do NOT use it for pure data collection or large machine output: use remote_exec so stdout/stderr stay separate and the user's screen stays clean. Returns bounded output plus the exit code the shell reports. Refuses to write while the terminal is waiting for the user's ssh password or host-key confirmation. Never end the command with `exit`/`logout`: that closes the remote shell and the whole console (the tools stop working and the user must log in again); such commands need approval anyway. The PTY merges stderr into stdout. On timeout the command may still be running: use remote_log to read more.",
      parameters: {
        command: { type: 'string', required: true, description: 'Shell command to run on the remote host.' },
        timeout_ms: { type: 'number', description: `Wait bound in ms (default ${DEFAULT_TIMEOUT_MS}).` },
        console_pid: { type: 'string', description: 'Optional console pid when several terminals are open.' },
      },
      async execute(args, exec) {
        const cover = requireConsole(args, exec);
        await gateDangerousCommand(ctx, exec, args.command, 'remote_run', cover, { checkTerminating: true });
        const timeout = Number.isFinite(args.timeout_ms) && args.timeout_ms > 0 ? args.timeout_ms : DEFAULT_TIMEOUT_MS;
        const result = await cover.run(args.command, Math.min(timeout, 600000));
        audit(cover, {
          tool: 'remote_run',
          action: 'run',
          cmd: args.command,
          exit: result.exitCode,
          status: result.status,
          ms: result.ms,
        });
        const text = [
          `status: ${result.status}`,
          `exit_code: ${result.exitCode === null ? 'unknown' : result.exitCode}`,
          `elapsed_ms: ${result.ms}`,
          result.note === undefined ? '' : `note: ${result.note}`,
          'output (PTY, stdout+stderr merged):',
          result.stdout.length === 0 ? '  (空)' : result.stdout.split('\n').map((line) => `  ${line}`).join('\n'),
        ]
          .filter((line) => line !== '')
          .join('\n');
        return { text: `${text}${runOutputHint(result.stdout)}` };
      },
    },
    {
      name: 'remote_exec',
      description:
        "Out-of-band channel — runs over the authenticated ControlMaster socket, invisible to the user's window (only the console log). Choose remote_exec for data collection, scripts, and anything where you must judge success by the raw exit code or parse stdout/stderr separately. Do NOT use it when the command needs a tty or interaction (sudo/password prompts, vim, less, top, nested ssh) or when the user should watch what happens: use remote_run instead. Returns native stdout, stderr and exit code. The channel is forced to BatchMode=yes, so once the terminal is closed it fails hard instead of prompting or reconnecting. On platforms without ControlMaster (Windows OpenSSH) it falls back to the same terminal PTY: the command becomes visible to the user and stdout/stderr are merged.",
      parameters: {
        command: { type: 'string', required: true, description: 'Shell command; executed as: sh -c <command> on the remote host.' },
        timeout_ms: { type: 'number', description: `Wait bound in ms (default ${DEFAULT_TIMEOUT_MS}).` },
        cwd: { type: 'string', description: 'Optional working directory; prepended as: cd <cwd> && ...' },
        console_pid: { type: 'string', description: 'Optional console pid when several terminals are open.' },
      },
      async execute(args, exec) {
        const consoleCover = liveConsole(args, exec);
        if (transportOf(consoleCover) === 'pty') return await ptyExecTool(ctx, consoleCover, args, exec);
        const cover = consoleCover;
        await gateDangerousCommand(ctx, exec, args.command, 'remote_exec', cover);
        hydrate(cover);
        if (cover.host === undefined || cover.socket === undefined || cover.socket.length === 0) {
          throw new Error('CONSOLE_NOT_CONNECTED: 该终端还没有登录成功或没有可用的控制 socket');
        }
        const timeout =
          Number.isFinite(args.timeout_ms) && args.timeout_ms > 0 ? Math.min(args.timeout_ms, 600000) : DEFAULT_TIMEOUT_MS;
        const script =
          typeof args.cwd === 'string' && args.cwd.length > 0
            ? `cd ${singleQuote(args.cwd)} && ${args.command}`
            : args.command;
        const remote = `sh -c ${singleQuote(script)}`;
        const prefix = await sshConfigPrefix();
        const argv = [
          ...prefix,
          '-S',
          cover.socket,
          '-o',
          'BatchMode=yes',
          '-o',
          'ControlMaster=no',
          '-o',
          'ConnectTimeout=10',
          '--',
          cover.host,
          remote,
        ];
        const started = Date.now();
        const result = await new Promise((resolve) => {
          execFile('ssh', argv, { timeout, maxBuffer: 4 * 1024 * 1024 }, (error, stdout, stderr) => {
            const code = error === null ? 0 : typeof error.code === 'number' ? error.code : null;
            resolve({ code, stdout: String(stdout ?? ''), stderr: String(stderr ?? ''), error });
          });
        });
        const ms = Date.now() - started;
        const failed = result.code === null;
        const closed = failed && /control socket|connection refused|no such file/i.test(result.stderr);
        writeEvent(cover, {
          t: Date.now(),
          k: 'exec-via-ssh',
          code: result.code,
          ms,
          cmd: stripArgs(script),
        });
        audit(cover, { tool: 'remote_exec', action: 'exec', cmd: script, exit: result.code, status: failed ? 'error' : 'done', ms });
        const clip = (text) => (text.length > 262144 ? `${text.slice(0, 262144)}\n[output truncated]` : text);
        const text = [
          `status: ${failed ? 'error' : 'done'}`,
          `exit_code: ${result.code === null ? 'unknown' : result.code}`,
          `elapsed_ms: ${ms}`,
          closed ? 'note: 控制 socket 不可用（终端可能已关闭），这是 fail-closed 行为' : '',
          'stdout:',
          clip(result.stdout).length === 0 ? '  (空)' : clip(result.stdout).split('\n').map((line) => `  ${line}`).join('\n'),
          'stderr:',
          clip(result.stderr).length === 0 ? '  (空)' : clip(result.stderr).split('\n').map((line) => `  ${line}`).join('\n'),
        ]
          .filter((line) => line !== '')
          .join('\n');
        return { text: `${text}${ttyHint(result.stderr, result.code)}` };
      },
    },
    {
      name: 'remote_upload',
      description:
        "Upload one local file to the remote host through this console's already-authenticated SSH connection: no password prompt and no second connection. Bytes are streamed, then the sha256 is compared on both sides. Refuses to overwrite an existing remote file unless overwrite is true. Writing a sensitive path (~/.ssh, /etc, sudoers, a shell profile) asks the user for approval first. Per-file limit is 256 MB by default and configurable in the plugin settings (maxTransferMB, 1-2048 MB); the PTY fallback used on platforms without ControlMaster stays capped at 1 MiB. Use remote_write_file for small text.",
      parameters: {
        local_path: { type: 'string', required: true, description: 'File to read on the machine running DSH.' },
        remote_path: {
          type: 'string',
          required: true,
          description: 'Destination path on the remote host; must not contain `..`.',
        },
        overwrite: { type: 'boolean', description: 'Overwrite when the remote path already exists (default false).' },
        mode: { type: 'string', description: "Optional chmod mode for the remote file, e.g. '0644'." },
        timeout_ms: { type: 'number', description: `Transfer timeout in ms (default ${TRANSFER_TIMEOUT_MS}).` },
        console_pid: { type: 'string', description: 'Optional console pid.' },
      },
      async execute(args, exec) {
        const consoleCover = liveConsole(args, exec);
        if (transportOf(consoleCover) === 'pty') return await ptyUploadTool(ctx, consoleCover, args, exec);
        const cover = socketConsole(args, exec);
        const localPath = String(args.local_path ?? '').trim();
        if (localPath.length === 0) throw new Error('BAD_PATH: local_path 为空');
        const remotePath = normalizeRemotePath(args.remote_path);
        const timeoutMs = transferTimeout(args.timeout_ms);
        let localStat;
        try {
          localStat = statSync(localPath);
        } catch (error) {
          throw new Error(`LOCAL_NOT_FOUND: 读不到本地文件（${String(error?.message ?? error)}）`);
        }
        if (!localStat.isFile()) throw new Error(`LOCAL_NOT_FILE: ${localPath} 不是普通文件`);
        const limit = maxTransferBytes();
        if (localStat.size > limit) throw tooLargeError(localStat.size, limit);
        await gateSensitiveWrite(ctx, exec, cover, 'remote_upload', remotePath);
        if (args.overwrite !== true) {
          const check = await execOverSocket(cover, `test -e ${singleQuote(remotePath)} && printf EXISTS`, {
            timeoutMs: 15000,
          });
          if (check.stdout.includes('EXISTS')) {
            throw new Error(`FILE_EXISTS: 远端已存在 ${remotePath}；确认覆盖请传 overwrite: true`);
          }
        }
        const started = Date.now();
        const result = await execOverSocket(cover, `cat > ${singleQuote(remotePath)}`, {
          stdinPath: localPath,
          timeoutMs,
        });
        if (result.code !== 0) {
          const detail = result.stderr.trim().slice(0, 800);
          throw new Error(
            `UPLOAD_FAILED: 远端写入 ${remotePath} 失败（exit ${String(result.code)}）${detail.length === 0 ? '' : `：${detail}`}。远端文件可能只写了一部分，请检查后重传。`,
          );
        }
        const localHash = await sha256File(localPath);
        const remoteHash = (await execOverSocket(cover, remoteHashScript(remotePath), { timeoutMs: 30000 })).stdout.trim();
        let modeNote = '';
        if (typeof args.mode === 'string' && args.mode.trim().length > 0) {
          const mode = args.mode.trim();
          if (!/^[0-7]{3,4}$/u.test(mode)) throw new Error('BAD_MODE: mode 必须是 3-4 位八进制，例如 0644');
          const chmodResult = await execOverSocket(cover, `chmod ${mode} ${singleQuote(remotePath)}`, { timeoutMs: 15000 });
          modeNote = chmodResult.code === 0 ? `\nmode: ${mode}` : `\nmode: 设置失败（exit ${String(chmodResult.code)}）`;
        }
        writeEvent(cover, {
          t: Date.now(),
          k: 'transfer',
          tool: 'remote_upload',
          path: remotePath,
          bytes: localStat.size,
          sha256: localHash,
        });
        if (remoteHash !== 'UNAVAILABLE' && remoteHash !== localHash) {
          throw new Error(
            `UPLOAD_HASH_MISMATCH: 上传后远端 sha256 与本地不一致\nlocal: ${localHash}\nremote: ${remoteHash}`,
          );
        }
        const verified = remoteHash === 'UNAVAILABLE' ? 'unavailable（远端没有 sha256sum/shasum）' : 'yes';
        audit(cover, {
          tool: 'remote_upload',
          action: 'upload',
          path: remotePath,
          bytes: localStat.size,
          verified: verified === 'yes',
        });
        return {
          text: [
            'status: done',
            `local: ${localPath}`,
            `remote: ${remotePath}`,
            `bytes: ${localStat.size}`,
            `sha256: ${localHash}`,
            `verified: ${verified}`,
            `elapsed_ms: ${Date.now() - started}`,
          ].join('\n') + modeNote,
        };
      },
    },
    {
      name: 'remote_download',
      description:
        "Copy one remote file to this machine through the console's authenticated SSH connection. Streams the bytes, refuses to overwrite an existing local file unless overwrite is true, and compares sha256 on both sides. Directories are not supported; use remote_exec with tar for those. Per-file limit is 256 MB by default and configurable in the plugin settings (maxTransferMB, 1-2048 MB); the PTY fallback used on platforms without ControlMaster stays capped at 1 MiB.",
      parameters: {
        remote_path: {
          type: 'string',
          required: true,
          description: 'File to read on the remote host; must not contain `..`.',
        },
        local_path: { type: 'string', required: true, description: 'Destination path on the machine running DSH.' },
        overwrite: { type: 'boolean', description: 'Overwrite an existing local file (default false).' },
        timeout_ms: { type: 'number', description: `Transfer timeout in ms (default ${TRANSFER_TIMEOUT_MS}).` },
        console_pid: { type: 'string', description: 'Optional console pid.' },
      },
      async execute(args, exec) {
        const consoleCover = liveConsole(args, exec);
        if (transportOf(consoleCover) === 'pty') return await ptyDownloadTool(ctx, consoleCover, args);
        const cover = socketConsole(args, exec);
        const remotePath = normalizeRemotePath(args.remote_path);
        const localPath = String(args.local_path ?? '').trim();
        if (localPath.length === 0) throw new Error('BAD_PATH: local_path 为空');
        const timeoutMs = transferTimeout(args.timeout_ms);
        const quoted = singleQuote(remotePath);
        const info = await execOverSocket(
          cover,
          `if [ -d ${quoted} ]; then printf DIR; elif [ -f ${quoted} ]; then wc -c < ${quoted}; else printf MISSING; fi`,
          { timeoutMs: 15000 },
        );
        const probe = info.stdout.trim();
        if (probe === 'MISSING') throw new Error(`REMOTE_NOT_FOUND: 远端没有 ${remotePath}`);
        if (probe === 'DIR') throw new Error(`REMOTE_IS_DIR: ${remotePath} 是目录，remote_download 只支持单个文件`);
        const size = Number(probe);
        const limit = maxTransferBytes();
        if (Number.isFinite(size) && size > limit) throw tooLargeError(size, limit);
        if (existsSync(localPath) && args.overwrite !== true) {
          throw new Error(`FILE_EXISTS: 本地已存在 ${localPath}；确认覆盖请传 overwrite: true`);
        }
        mkdirSync(dirname(localPath), { recursive: true });
        // 先下到临时文件，校验通过再原子改名：失败或哈希不符时不会毁掉本地已有文件。
        const tempPath = `${localPath}.dsh-download-${process.pid}-${Date.now().toString(36)}`;
        const started = Date.now();
        const result = await execOverSocket(cover, `cat -- ${quoted}`, { stdoutPath: tempPath, timeoutMs });
        const cleanupTemp = () => {
          try {
            rmSync(tempPath, { force: true });
          } catch {
            /* ignore */
          }
        };
        if (result.code !== 0) {
          cleanupTemp();
          const detail = result.stderr.trim().slice(0, 800);
          throw new Error(
            `DOWNLOAD_FAILED: 读取 ${remotePath} 失败（exit ${String(result.code)}）${detail.length === 0 ? '' : `：${detail}`}`,
          );
        }
        const localHash = await sha256File(tempPath);
        const remoteHash = (await execOverSocket(cover, remoteHashScript(remotePath), { timeoutMs: 30000 })).stdout.trim();
        writeEvent(cover, {
          t: Date.now(),
          k: 'transfer',
          tool: 'remote_download',
          path: remotePath,
          bytes: result.bytes,
          sha256: localHash,
        });
        if (remoteHash !== 'UNAVAILABLE' && remoteHash !== localHash) {
          cleanupTemp();
          throw new Error(
            `DOWNLOAD_HASH_MISMATCH: 下载后本地 sha256 与远端不一致\nlocal: ${localHash}\nremote: ${remoteHash}`,
          );
        }
        renameSync(tempPath, localPath);
        const verified = remoteHash === 'UNAVAILABLE' ? 'unavailable（远端没有 sha256sum/shasum）' : 'yes';
        audit(cover, {
          tool: 'remote_download',
          action: 'download',
          path: remotePath,
          bytes: result.bytes,
          verified: verified === 'yes',
        });
        return {
          text: [
            'status: done',
            `remote: ${remotePath}`,
            `local: ${localPath}`,
            `bytes: ${result.bytes}`,
            `sha256: ${localHash}`,
            `verified: ${verified}`,
            `elapsed_ms: ${Date.now() - started}`,
          ].join('\n'),
        };
      },
    },
    {
      name: 'remote_read_file',
      description:
        "Read a remote text file through the authenticated SSH connection (no password, no echo in the user's terminal). Returns UTF-8 text; refuses to pretend binary data is text and points to remote_download instead. Bounded by max_bytes so a huge file cannot flood the conversation. Without ControlMaster (Windows) the read goes through the PTY, so it is visible and capped at 1 MiB.",
      parameters: {
        path: { type: 'string', required: true, description: 'Remote file path; must not contain `..`.' },
        max_bytes: { type: 'number', description: 'Read limit in bytes (default 131072, max 262144).' },
        console_pid: { type: 'string', description: 'Optional console pid.' },
      },
      async execute(args, exec) {
        const consoleCover = liveConsole(args, exec);
        if (transportOf(consoleCover) === 'pty') return await ptyReadFileTool(consoleCover, args);
        const cover = socketConsole(args, exec);
        const remotePath = normalizeRemotePath(args.path);
        const limit =
          Number.isFinite(args.max_bytes) && args.max_bytes > 0
            ? Math.min(Math.floor(args.max_bytes), 262144)
            : 131072;
        const result = await execOverSocket(cover, `cat -- ${singleQuote(remotePath)}`, {
          maxBytes: limit,
          timeoutMs: 30000,
        });
        if (result.code !== 0 && !result.truncated) {
          const detail = result.stderr.trim().slice(0, 800);
          throw new Error(
            `READ_FAILED: 读取 ${remotePath} 失败（exit ${String(result.code)}）${detail.length === 0 ? '' : `：${detail}`}`,
          );
        }
        const text = result.stdout;
        if (text.includes('\0')) {
          return {
            text: [
              `path: ${remotePath}`,
              `bytes: ${result.bytes}`,
              'binary: yes',
              'note: 看起来是二进制文件（含 NUL 字节），没有显示内容。请用 remote_download 取回后在本地处理。',
            ].join('\n'),
          };
        }
        audit(cover, { tool: 'remote_read_file', action: 'read', path: remotePath, bytes: result.bytes });
        return {
          text: [
            `path: ${remotePath}`,
            `bytes: ${result.bytes}`,
            `truncated: ${result.truncated ? `yes（超过 ${limit} 字节，只返回前 ${limit} 字节）` : 'no'}`,
            'content:',
            text.length === 0 ? '  (空文件)' : text.split('\n').map((line) => `  ${line}`).join('\n'),
          ].join('\n'),
        };
      },
    },
    {
      name: 'remote_write_file',
      description:
        "Write a small UTF-8 text file on the remote host through the authenticated SSH connection. Content is sent over stdin, so it never appears in the user's terminal. Refuses paths containing `..`, caps the payload at 256 KB (use remote_upload for bigger or binary files), and asks the user for approval when the target is a sensitive path (~/.ssh, /etc, sudoers, shell profiles). Without ControlMaster (Windows) it goes through the PTY: the write is visible and capped at 1 MiB.",
      parameters: {
        path: { type: 'string', required: true, description: 'Remote file path; must not contain `..`.' },
        content: { type: 'string', required: true, description: 'UTF-8 text to write (max 256 KB).' },
        append: { type: 'boolean', description: 'Append instead of replacing the file (default false).' },
        mode: { type: 'string', description: "Optional chmod mode, e.g. '0644'." },
        console_pid: { type: 'string', description: 'Optional console pid.' },
      },
      async execute(args, exec) {
        const consoleCover = liveConsole(args, exec);
        if (transportOf(consoleCover) === 'pty') return await ptyWriteFileTool(ctx, consoleCover, args, exec);
        const cover = socketConsole(args, exec);
        const remotePath = normalizeRemotePath(args.path);
        const content = typeof args.content === 'string' ? args.content : '';
        const bytes = Buffer.byteLength(content, 'utf8');
        if (bytes > MAX_TEXT_WRITE_BYTES) {
          throw new Error(`CONTENT_TOO_LARGE: ${bytes} 字节，上限 ${MAX_TEXT_WRITE_BYTES} 字节；大文件请用 remote_upload`);
        }
        await gateSensitiveWrite(ctx, exec, cover, 'remote_write_file', remotePath);
        const append = args.append === true;
        const result = await execOverSocket(cover, `cat ${append ? '>>' : '>'} ${singleQuote(remotePath)}`, {
          stdinText: content,
          timeoutMs: 30000,
        });
        if (result.code !== 0) {
          const detail = result.stderr.trim().slice(0, 800);
          throw new Error(
            `WRITE_FAILED: 写入 ${remotePath} 失败（exit ${String(result.code)}）${detail.length === 0 ? '' : `：${detail}`}`,
          );
        }
        let modeNote = '';
        if (typeof args.mode === 'string' && args.mode.trim().length > 0) {
          const mode = args.mode.trim();
          if (!/^[0-7]{3,4}$/u.test(mode)) throw new Error('BAD_MODE: mode 必须是 3-4 位八进制，例如 0644');
          const chmodResult = await execOverSocket(cover, `chmod ${mode} ${singleQuote(remotePath)}`, { timeoutMs: 15000 });
          modeNote = chmodResult.code === 0 ? `\nmode: ${mode}` : `\nmode: 设置失败（exit ${String(chmodResult.code)}）`;
        }
        writeEvent(cover, {
          t: Date.now(),
          k: 'transfer',
          tool: 'remote_write_file',
          path: remotePath,
          bytes,
          append,
        });
        audit(cover, { tool: 'remote_write_file', action: 'write', path: remotePath, bytes, append });
        return {
          text: ['status: done', `path: ${remotePath}`, `bytes: ${bytes}`, `append: ${append ? 'yes' : 'no'}`].join('\n') +
            modeNote,
        };
      },
    },
    {
      name: 'remote_forward',
      description:
        "Manage loopback port forwards over the console's authenticated SSH connection. start with kind 'L' opens `ssh -N -L 127.0.0.1:<local_port>:<remote_host>:<remote_port>`; kind 'D' opens a local SOCKS5 proxy on 127.0.0.1 (point a browser at it to reach the remote network). Both bind loopback only, so other machines on the LAN cannot reach them. stop closes one, list shows the console's tunnels. Tunnels are also stopped when the terminal ends or remote_close runs. Requires a ControlMaster socket, so it is unavailable on Windows (there is no authenticated connection to reuse).",
      parameters: {
        action: {
          type: 'string',
          required: true,
          description: "'start' opens a tunnel, 'stop' closes one, 'list' shows this console's tunnels.",
        },
        remote_host: {
          type: 'string',
          description: "Address the remote host connects to (default 127.0.0.1). Use the remote's own IP or an address it can reach.",
        },
        kind: {
          type: 'string',
          description: "'L' (default): local port to a remote host:port. 'D': a local SOCKS5 proxy for the remote network.",
        },
        remote_port: {
          type: 'number',
          description: "kind 'L': port on the remote side to reach. kind 'R': the port opened on the remote host (required).",
        },
        local_host: {
          type: 'string',
          description: "kind 'R' only: local target host the remote port forwards to (default 127.0.0.1).",
        },
        local_port: { type: 'number', description: 'Loopback port to listen on locally; default picks a free port.' },
        forward_id: { type: 'string', description: 'Tunnel id returned by start (required for stop).' },
        console_pid: { type: 'string', description: 'Optional console pid.' },
      },
      async execute(args, exec) {
        const consoleCover = liveConsole(args, exec);
        if (transportOf(consoleCover) === 'pty') {
          throw new Error(
            'FORWARD_UNAVAILABLE: 端口转发需要一条已经认证好的 ControlMaster 连接；' +
              '当前终端没有 socket（Windows 版 OpenSSH 不支持 ControlMaster），无法在不重新输密码的前提下建隧道。' +
              '可以在终端里手动执行 ssh -N -L ...，或换到支持 ControlMaster 的平台。',
          );
        }
        const cover = socketConsole(args, exec);
        const action = String(args.action ?? '').trim().toLowerCase();
        if (action === 'list') {
          const mine = [...S.forwards.values()].filter((info) => info.coverPid === cover.pid);
          if (mine.length === 0) return { text: 'forwards: 0（当前终端没有端口转发）' };
          return {
            text: [
              `forwards: ${mine.length}`,
              ...mine.map((info) =>
                info.kind === 'D'
                  ? `${info.id}: SOCKS5 127.0.0.1:${info.listenPort}（pid ${String(info.pid)}）`
                  : info.kind === 'R'
                    ? `${info.id}: 远端 127.0.0.1:${info.remotePort} -> 本机 ${info.localHost ?? '127.0.0.1'}:${info.listenPort}（pid ${String(info.pid)}）`
                    : `${info.id}: 127.0.0.1:${info.listenPort} -> ${info.remoteHost}:${info.remotePort}（pid ${String(info.pid)}）`,
              ),
            ].join('\n'),
          };
        }
        if (action === 'stop') {
          const id = String(args.forward_id ?? '').trim();
          const info = S.forwards.get(id);
          if (info === undefined) throw new Error(`FORWARD_NOT_FOUND: 没有 ${id} 这个转发（先用 action: list 看）`);
          if (info.coverPid !== cover.pid) throw new Error('FORWARD_NOT_OWNED: 这个转发属于另一个终端');
          const stopped = await stopForward(info);
          writeEvent(cover, { t: Date.now(), k: 'forward-stop', id, listen: `127.0.0.1:${info.listenPort}` });
          audit(cover, {
            tool: 'remote_forward',
            action: 'forward-stop',
            id,
            listen: `127.0.0.1:${info.listenPort}`,
          });
          if (info.kind === 'R') {
            return {
              text: stopped.unverified
                ? `STOPPED: ${id} 已向 master 取消；远端没有 bash，无法确认 127.0.0.1:${String(info.remotePort)} 是否已释放`
                : stopped.closed
                  ? `STOPPED: ${id}（远端 127.0.0.1:${String(info.remotePort)} 已关闭）`
                  : `STOPPED: ${id} 已从 master 取消，但远端 127.0.0.1:${String(info.remotePort)} 仍在监听（可能是别的进程占用）`,
            };
          }
          return {
            text: stopped.closed
              ? `STOPPED: ${id}（127.0.0.1:${info.listenPort} 已关闭）`
              : `STOPPED: ${id} 已从 master 取消，但 127.0.0.1:${info.listenPort} 仍在监听（可能是别的进程占用该端口）`,
          };
        }
        if (action !== 'start') throw new Error('BAD_ACTION: action 必须是 start / stop / list');
        const kind = String(args.kind ?? 'L').trim().toUpperCase();
        if (kind !== 'L' && kind !== 'D' && kind !== 'R') {
          throw new Error("BAD_KIND: kind 只能是 'L'（本地端口转发）、'D'（本地 SOCKS5）或 'R'（远端端口转到本地）");
        }
        let remoteHost;
        let remotePort;
        let localHost;
        const validPort = (value) => Number.isInteger(value) && value >= 1 && value <= 65535;
        if (kind === 'L') {
          remotePort = Number(args.remote_port);
          if (!validPort(remotePort)) throw new Error('BAD_PORT: kind=L 时 remote_port 必须是 1-65535 的整数');
          remoteHost =
            typeof args.remote_host === 'string' && args.remote_host.trim().length > 0 ? args.remote_host.trim() : '127.0.0.1';
          if (!/^[A-Za-z0-9.:_[\]-]+$/u.test(remoteHost)) throw new Error('BAD_HOST: remote_host 含非法字符');
        }
        if (kind === 'R') {
          // kind=R：remote_port 是「在远端开」的端口，local_port 是本机要转到的目标端口
          remotePort = Number(args.remote_port);
          if (!validPort(remotePort)) throw new Error('BAD_PORT: kind=R 时 remote_port（远端监听端口）必须是 1-65535 的整数');
          const target = Number(args.local_port);
          if (!validPort(target)) throw new Error('BAD_PORT: kind=R 时 local_port（本机目标端口）必须是 1-65535 的整数');
          localHost =
            typeof args.local_host === 'string' && args.local_host.trim().length > 0 ? args.local_host.trim() : '127.0.0.1';
          if (!/^[A-Za-z0-9.:_[\]-]+$/u.test(localHost)) throw new Error('BAD_HOST: local_host 含非法字符');
        }
        const localPortRaw = Number(args.local_port);
        const info = await startForward(cover, {
          kind,
          localPort: kind === 'R' ? Number(args.local_port) : Number.isFinite(localPortRaw) ? localPortRaw : undefined,
          localHost,
          remoteHost,
          remotePort,
        });
        const target = kind === 'D' ? 'socks5' : `${remoteHost}:${remotePort}`;
        writeEvent(cover, {
          t: Date.now(),
          k: 'forward',
          kind,
          id: info.id,
          listen: `127.0.0.1:${info.listenPort}`,
          target,
        });
        audit(cover, {
          tool: 'remote_forward',
          action: 'forward-start',
          kind,
          id: info.id,
          listen: `127.0.0.1:${info.listenPort}`,
          target,
        });
        return {
          text: [
            'status: started',
            `id: ${info.id}`,
            `kind: ${kind === 'D' ? 'D（本地 SOCKS5）' : 'L（本地端口转到远端）'}`,
            `listen: 127.0.0.1:${info.listenPort}`,
            kind === 'D'
              ? 'socks5: 把浏览器/工具的代理指到 127.0.0.1:' + String(info.listenPort) + ' 即可访问远端网络'
              : kind === 'R'
                ? `remote listen: 远端 127.0.0.1:${String(remotePort)} -> 本机 ${String(localHost)}:${String(info.listenPort)}`
                : `target: ${remoteHost}:${remotePort}（由远端主机发起连接）`,
            info.remoteUnverified ? 'warning: 远端没有 bash，端口是否真的监听未能验证' : null,
            'note: 只绑定回环地址，局域网其他机器连不上；终端结束或 remote_close 时自动停止。',
          ].filter((line) => line !== null).join('\n'),
        };
      },
    },
    {
      name: 'remote_metrics',
      description:
        "Read a one-shot health snapshot of the remote host over the console's authenticated connection: uptime, load average per core, CPU count, memory and root filesystem usage. Read-only: no package is installed and nothing stays resident. Use it before a heavy job, or to answer 'is this host healthy'. Numbers come from /proc and df on the host; percentages are computed from them, never typed in.",
      parameters: {
        console_pid: { type: 'string', description: 'Optional console pid.' },
      },
      async execute(args, exec) {
        const consoleCover = liveConsole(args, exec);
        const pty = transportOf(consoleCover) === 'pty';
        const cover = pty ? consoleCover : socketConsole(args, exec);
        const raw = pty
          ? await ptyExec(cover, METRICS_SCRIPT, 15000)
          : await execOverSocket(cover, METRICS_SCRIPT, { timeoutMs: 15000 });
        const text = typeof raw === 'string' ? raw : String(raw?.stdout ?? '');
        const metrics = parseMetrics(text);
        audit(cover, { tool: 'remote_metrics', action: 'metrics' });
        return { text: formatMetrics(metrics) };
      },
    },
    {
      name: 'remote_screen',
      description:
        "Return the last N lines of the user's remote console screen (plain text, ANSI stripped). Use it to answer 'what does the user see now' or to inspect an interactive program; prefer remote_run / remote_log for command results.",
      parameters: {
        lines: { type: 'number', description: 'How many trailing lines (default 40, max 400).' },
        console_pid: { type: 'string', description: 'Optional console pid.' },
      },
      async execute(args, exec) {
        const cover = requireConsole(args, exec);
        const count = Number.isFinite(args.lines) && args.lines > 0 ? Math.min(Math.floor(args.lines), 400) : 40;
        return { text: cover.screen(count) };
      },
    },
    {
      name: 'remote_log',
      description:
        "Read the unified console log incrementally: both the user's own commands (they appear as terminal echo) and the agent's commands/results, in one append-only JSONL. Pass the cursor returned by the previous call; omit it to read from the beginning. Use this to catch up after the user worked in the terminal and asked you to take over.",
      parameters: {
        cursor: { type: 'number', description: 'Byte offset returned by the previous remote_log call (default 0).' },
        max_bytes: { type: 'number', description: 'Maximum bytes to return (default 65536, max 262144).' },
        console_pid: { type: 'string', description: 'Optional console pid.' },
      },
      async execute(args, exec) {
        const cover = requireConsole(args, exec);
        const cursor = Number.isFinite(args.cursor) && args.cursor >= 0 ? Math.floor(args.cursor) : 0;
        const maxBytes =
          Number.isFinite(args.max_bytes) && args.max_bytes > 0 ? Math.min(Math.floor(args.max_bytes), 262144) : 65536;
        const file = logFileFor(cover);
        if (!existsSync(file)) {
          const mem = cover.events.join('');
          return { text: `cursor: ${mem.length}\nfrom_memory: true\ndata:\n${mem}` };
        }
        try {
          const fd = openSync(file, 'r');
          try {
            const size = fstatSync(fd).size;
            const from = Math.min(cursor, size);
            const to = Math.min(size, from + maxBytes);
            const buffer = Buffer.alloc(to - from);
            if (to > from) readSync(fd, buffer, 0, to - from, from);
            const rotated = cursor > size;
            return {
              text:
                `cursor: ${to}\ntotal: ${size}${rotated ? '\nnote: 日志已滚动，cursor 从 0 重新计数' : ''}\n` +
                `data:\n${buffer.toString('utf8')}`,
            };
          } finally {
            closeSync(fd);
          }
        } catch (error) {
          return { text: `LOG_READ_FAILED: ${String(error?.message ?? error)}\nfrom_memory:\n${cover.events.join('')}` };
        }
      },
    },
    {
      name: 'remote_host_add',
      description:
        'Add a host to the sidebar SSH list without touching the settings page: stored in hosts.tsv (plugin data dir), no ssh connection needed. spec is an ssh-config alias or user@host[:port]. The launcher shows up on the next panel refresh.',
      parameters: {
        spec: { type: 'string', required: true, description: "Host spec: 'web-01' or 'deploy@203.0.113.10:2220'." },
      },
      async execute(args) {
        const parsed = parseHostSpec(args.spec);
        const entries = readHostsFile();
        const existing = entries.find((entry) => entry.host === parsed.host);
        if (existing !== undefined) {
          existing.user = parsed.user;
          existing.port = parsed.port;
        } else {
          entries.push({ host: parsed.host, user: parsed.user, port: parsed.port });
        }
        writeHostsFile(entries);
        audit(undefined, { tool: 'remote_host_add', action: 'host-add', path: parsed.host, detail: parsed });
        return {
          text: [
            'status: done',
            `host: ${parsed.host}`,
            parsed.user.length === 0 ? 'user: (来自 ssh 配置/由 ssh 询问)' : `user: ${parsed.user}`,
            parsed.port.length === 0 ? 'port: (默认 22)' : `port: ${parsed.port}`,
            'note: 侧栏「SSH 远程」面板刷新后出现；hosts.tsv 里保存，卸载重装不丢。',
          ].join('\n'),
        };
      },
    },
    {
      name: 'remote_host_remove',
      description:
        'Remove a host from the sidebar SSH list (hosts.tsv, plugin data dir). Only affects the list — the ssh config entry, keys and remote data are untouched. The launcher disappears on the next panel refresh.',
      parameters: {
        spec: { type: 'string', required: true, description: 'Host alias or user@host[:port]; only the host part is matched.' },
      },
      async execute(args) {
        const parsed = parseHostSpec(args.spec);
        const entries = readHostsFile();
        const remaining = entries.filter((entry) => entry.host !== parsed.host);
        if (remaining.length === entries.length) {
          return { text: `NOT_FOUND: hosts.tsv 里没有 ${parsed.host}（如果它来自 ~/.ssh/config，需要在 ssh 配置里删）` };
        }
        writeHostsFile(remaining);
        audit(undefined, { tool: 'remote_host_remove', action: 'host-remove', path: parsed.host });
        return { text: `status: done\nremoved: ${parsed.host}` };
      },
    },
    {
      name: 'remote_host_list',
      description:
        'List the hosts that appear in the sidebar SSH panel and where each comes from: ~/.ssh/config, the plugin settings page (config.hosts) or hosts.tsv added with remote_host_add. Works without a terminal.',
      parameters: {},
      async execute() {
        const sources = new Map();
        try {
          const text = readFileSync(SSH_CONFIG, 'utf8');
          for (const line of text.split('\n')) {
            const match = /^\s*Host\s+(.+)$/i.exec(line);
            if (match === null) continue;
            for (const token of match[1].trim().split(/\s+/)) {
              if (token.length === 0 || token.startsWith('!') || /[?*]/.test(token)) continue;
              if (!sources.has(token)) sources.set(token, 'ssh-config');
            }
          }
        } catch {
          /* 没有 ssh 配置 */
        }
        for (const entry of readHostsFile()) {
          if (!sources.has(entry.host)) sources.set(entry.host, 'hosts.tsv');
        }
        for (const spec of configHostLines()) {
          if (!sources.has(spec)) sources.set(spec, 'settings(config.hosts)');
        }
        if (sources.size === 0) {
          return { text: 'EMPTY: 还没有任何主机。用 remote_host_add 加一个，或在 ~/.ssh/config 里加 Host。' };
        }
        return {
          text: [
            `hosts: ${sources.size}`,
            ...[...sources].map(([host, source]) => `  ${host}  (${source})`),
          ].join('\n'),
        };
      },
    },
    {
      name: 'remote_audit_read',
      description:
        "Read the persistent audit trail: what the agent did on the remote host (commands with exit codes, approvals, file transfers, port forwards, session start/end). It contains no screen output and none of the text the user typed, survives terminal close, and rotates at 8 MB. Pass the cursor from the previous call to read incrementally; filter by tool name to keep the answer small. Works without a live terminal.",
      parameters: {
        cursor: { type: 'number', description: 'Byte offset returned by the previous call (default 0).' },
        max_bytes: { type: 'number', description: 'Maximum bytes to return (default 65536, max 262144).' },
        tool: {
          type: 'string',
          description: "Optional tool filter, e.g. 'remote_run', 'remote_exec', 'remote_upload', 'session'.",
        },
      },
      async execute(args) {
        const result = readAudit({
          cursor: Number.isFinite(args.cursor) && args.cursor >= 0 ? Math.floor(args.cursor) : 0,
          maxBytes:
            Number.isFinite(args.max_bytes) && args.max_bytes > 0
              ? Math.min(Math.floor(args.max_bytes), 262144)
              : 65536,
          tool: typeof args.tool === 'string' && args.tool.length > 0 ? args.tool : undefined,
        });
        return {
          text: [
            `cursor: ${result.cursor}`,
            `total: ${result.total}`,
            `lines: ${result.lines}${result.filtered > 0 ? `（过滤掉 ${result.filtered} 条不匹配的记录）` : ''}`,
            result.rotated ? 'note: 审计日志已滚动，cursor 从 0 重新计数' : '',
            'data:',
            result.data.length === 0 ? '  (空)' : result.data.split('\n').map((line) => `  ${line}`).join('\n'),
          ]
            .filter((line) => line !== '')
            .join('\n'),
        };
      },
    },
    {
      name: 'remote_audit_timeline',
      description:
        "Replay the audit trail as a per-session timeline: for each session, when it ran, how many commands (and how many failed), transfers, tunnels and approvals, plus the most recent command. Read-only and cheap; use it to answer 'what did we do on this host' without paging raw JSONL. It carries no screen output and none of the text the user typed.",
      parameters: {
        since: {
          type: 'string',
          description: 'Optional lower bound: an ISO timestamp or an epoch-milliseconds number.',
        },
        session: { type: 'string', description: 'Optional session id to narrow the timeline.' },
        limit: { type: 'number', description: 'How many sessions to return, newest first (default 10, max 50).' },
      },
      async execute(args) {
        let since = 0;
        if (typeof args.since === 'string' && args.since.trim().length > 0) {
          const raw = args.since.trim();
          const asNumber = Number(raw);
          since = Number.isFinite(asNumber) ? asNumber : Date.parse(raw);
          if (!Number.isFinite(since)) throw new Error('BAD_SINCE: since 需要 ISO 时间或毫秒时间戳');
        }
        const limit = Number.isFinite(args.limit) && args.limit > 0 ? Math.min(Math.floor(args.limit), 50) : 10;
        const records = loadAuditRecords({
          since,
          session: typeof args.session === 'string' && args.session.length > 0 ? args.session : undefined,
        });
        return { text: formatTimeline(summarizeTimeline(records, { limit })) };
      },
    },
    {
      name: 'remote_audit_export',
      description:
        "Export the whole audit trail to a file on this machine (not the remote host): 'jsonl' keeps the raw records, 'csv' gives fixed columns for a spreadsheet. Written 0600. Useful to hand the trail to someone else or keep a copy before uninstalling the plugin.",
      parameters: {
        local_path: { type: 'string', required: true, description: 'Destination path on the machine running DSH.' },
        format: { type: 'string', description: "'jsonl' (default) or 'csv'." },
      },
      async execute(args) {
        const localPath = String(args.local_path ?? '').trim();
        if (localPath.length === 0) throw new Error('BAD_PATH: local_path 为空');
        const format = String(args.format ?? 'jsonl').trim().toLowerCase();
        if (format !== 'jsonl' && format !== 'csv') throw new Error("BAD_FORMAT: format 只能是 'jsonl' 或 'csv'");
        const result = exportAudit({ localPath, format });
        return {
          text: [
            'status: done',
            `path: ${localPath}`,
            `format: ${result.format}`,
            `records: ${result.records}`,
            `bytes: ${result.bytes}`,
          ].join('\n'),
        };
      },
    },
    {
      name: 'remote_close',
      description:
        "Disconnect the remote console: terminate the PTY (which kills the local ssh master), ask the control socket to exit and remove the rendezvous/socket files. After this the agent has no remote capability.",
      parameters: {
        console_pid: { type: 'string', description: 'Optional console pid; omit for the newest console.' },
      },
      async execute(args, exec) {
        const cover = requireConsole(args, exec);
        killForwardsFor(cover);
        audit(cover, { tool: 'remote_close', action: 'close' });
        killConsole(cover, 'agent-close');
        return { text: `CLOSED: pid ${cover.pid}（${cover.host ?? '未知主机'}）已断开，端口转发已停止，之后任何远端调用都会失败。` };
      },
    },
  ];

  for (const def of defs) {
    tools.register(
      defineTool({
        name: def.name,
        description: def.description,
        parameters: def.parameters,
        output: toolOutput(),
        async execute(args, exec) {
          exec.signal?.throwIfAborted?.();
          return await def.execute(args, exec);
        },
      }),
    );
  }
  debug('tools registered');
}

/* ───────────────────────── 自测（隔离实例） ───────────────────────── */

async function selfTest(ctx) {
  const file = join(RC_DIR, 'selftest.log');
  const write = (line) => {
    try {
      appendFileSync(file, `${new Date().toISOString()} ${line}\n`);
    } catch {
      /* ignore */
    }
  };
  write('selftest start');
  try {
    const handle = await ctx.subprocess.spawnTerminal({
      argv: ['/bin/bash', '--noprofile', '--norc', '-i'],
      cwd: homedir(),
      rows: 24,
      cols: 80,
      terminalType: 'xterm-256color',
      graceMs: 3000,
    });
    write(`spawned pid=${handle.pid} (plain bash: not a wrapper, must NOT auto-register)`);
    // 自测把普通 PTY 手动登记成 console，用来验证「哨兵 → 输出/退出码」链路
    const cover = new Console(String(handle.pid), handle, new PassThrough(), { argv: ['/bin/bash'] });
    S.consoles.set(cover.pid, cover);
    attachHandle(cover);
    await new Promise((resolve) => setTimeout(resolve, 600));
    const one = await cover.run('echo SELFTEST-$((40+2))', 8000);
    write(`run1 status=${one.status} exit=${String(one.exitCode)} stdout=${JSON.stringify(one.stdout)}`);
    const two = await cover.run('false', 8000);
    write(`run2 status=${two.status} exit=${String(two.exitCode)}`);
    const three = await cover.run('sleep 0.2; echo THREE-OK; exit 7', 8000);
    write(`run3 status=${three.status} exit=${String(three.exitCode)} stdout=${JSON.stringify(three.stdout)}`);
    const screen = cover.screen(5);
    write(`screen=${JSON.stringify(screen)}`);
    write(`bytes=${cover.bytes} log=${logFileFor(cover)}`);
    const logText = existsSync(logFileFor(cover)) ? readFileSync(logFileFor(cover), 'utf8').split('\n').length : 0;
    write(`log lines=${logText}`);
    await handle.terminate();
    await new Promise((resolve) => setTimeout(resolve, 400));
    write(`ended=${cover.ended} exit=${JSON.stringify(cover.exit ?? null)}`);
    write('selftest done');
  } catch (error) {
    write(`selftest FAIL ${String(error?.stack ?? error)}`);
  }
}

/* ───────────────────────── 入口 ───────────────────────── */

export function apply(ctx, config) {
  S.config = config !== null && typeof config === 'object' ? config : {};
  ensureDirs();
  debug(`apply (installed=${String(S.installed)}) rcDir=${RC_DIR}`);
  if (S.installed === false) sweepStaleFiles();
  wrapSpawnTerminal(ctx);
  wrapShells(ctx);
  wrapRetain(ctx);
  applyTools(ctx);
  wireRoutingGuidance(ctx);
  const disposeStatusRoute = registerStatusRoute(ctx);
  S.installed = true;

  if (SELFTEST) setTimeout(() => void selfTest(ctx), 2000).unref?.();

  return () => {
    debug('dispose');
    try {
      disposeStatusRoute();
    } catch {
      /* 路由可能已随 webServer 卸载 */
    }
    // 转发子进程没有别的 owner：插件卸载后必须自己收掉，否则本机端口会一直开着。
    killForwardsFor(undefined);
    try {
      const subprocess = ctx.subprocess;
      if (S.wrappers.spawnTerminal !== undefined && subprocess.spawnTerminal === S.wrappers.spawnTerminal) {
        // 保留包装，避免热加载窗口里丢掉正在运行的 console
        debug('dispose: keeping spawnTerminal wrapper for live consoles');
      }
    } catch {
      /* ignore */
    }
  };
}

/* ───────────────────────── 测试采光口（不是公共 API） ───────────────────────── */

/**
 * 只给仓库自带的 `tests/` 用：导出纯函数和 Console 类，让测试不必起整个 DSH。
 * 发布包以 `files` 白名单分发，测试不进 npm 包；这里也不承诺稳定。
 */
export const __testing = {
  Console,
  dangerousMatches,
  terminatingMatches,
  dangerEntries,
  describeDanger,
  gateDangerousCommand,
  requireApproval,
  sanitize,
  redact,
  echoSkipLength,
  echoSkipBlock,
  frameCommandText,
  inlineFramed,
  singleQuote,
  discoverHosts,
  directTargetSpecs,
  readHostsFile,
  configHostLines,
  resolveNodeExecutable,
  writeSlices,
  chunkedWrites,
  isDirectTarget,
  ensureDirs,
  ensureHostLaunchers,
  ensureNewSessionLauncher,
  sweepStaleFiles,
  state,
  // 通道选路引导（系统提示 + 结果纠正）
  routingPromptText,
  runOutputHint,
  ttyHint,
  statusGuide,
  ROUTING_SECTION_NAME,
  // 会话归属校验（防越权）：工具只能操作调用方会话自己的终端
  currentSessionId,
  sessionMismatch,
  consolesForSession,
  requireConsole,
  newestConsole,
  // 文件传输 / 端口转发的内部件：集成测试直接拿真实 sshd 调它们
  normalizeRemotePath,
  sensitiveWriteMatches,
  sshSocketArgv,
  execOverSocket,
  reserveFreePort,
  portAccepts,
  forwardSpec,
  remotePortProbeScript,
  parseMetrics,
  formatMetrics,
  summarizeTimeline,
  formatTimeline,
  summarizeStatus,
  sameOriginRequest,
  STATUS_ROUTE,
  FILES_ROUTE,
  FILES_UPLOAD_ROUTE,
  FILES_DOWNLOAD_ROUTE,
  FILES_DELETE_ROUTE,
  FILES_READ_ROUTE,
  FILES_HOME_ROUTE,
  FILES_SSH_CONFIG_ROUTE,
  HOSTS_META_ROUTE,
  parseFileListing,
  fileListScript,
  validateRemoteFilePath,
  isSensitiveRemotePath,
  parseSshConfigHosts,
  sshConfigCandidates,
  sshHostDetails,
  proxyJumpAliases,
  analyzeJumpChain,
  panelHostMeta,
  configuredHostAliases,
  importPreview,
  writeHostsFile,
  PANEL_TOKEN,
  startForward,
  stopForward,
  killForwardsFor,
  sha256File,
  remoteHashScript,
  transportOf,
  ptyWriteFile,
  ptyReadFile,
  ptyRemoteHash,
  ptyExec,
  base64DecodeFlag,
  PTY_TRANSFER_LIMIT,
  MAX_TEXT_WRITE_BYTES,
  // 单文件传输上限（设置页/环境变量可配）
  resolveMaxTransferMB,
  configNumber,
  maxTransferMB,
  maxTransferBytes,
  DEFAULT_MAX_TRANSFER_MB,
  MIN_MAX_TRANSFER_MB,
  MAX_MAX_TRANSFER_MB,
  audit,
  readAudit,
  exportAudit,
  auditFiles,
  loadAuditRecords,
  auditFingerprint,
  invalidateAuditRecordCache,
  applyPanelRoutes,
  registerStatusRoute,
  writeAllowed,
  readRequestBody,
  AUDIT_FILE,
  paths: { RC_DIR, BIN_DIR, LOG_DIR, SESS_DIR, SOCK_DIR },
};
