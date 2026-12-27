/**
 * 真实 bash 的完成检测测试：用一条管道把交互 bash 的 stdout/stderr 合成单流（近似 PTY 的字节顺序），
 * 不依赖 ssh / PTY / 终端尺寸。验证 OSC 钩子、多行命令、# 注释、钩子丢失自愈，以及 __dsh / inline 回退。
 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { after, describe, it } from 'node:test';

process.env.DSH_REMOTE_CONSOLE_DIR = mkdtempSync(join(tmpdir(), 'dsh-rc-bash-'));
process.env.DSH_RC_NO_CLEAR = '1';

const { __testing } = await import('../lib/index.js');
const { Console, ensureDirs } = __testing;
ensureDirs();

const HOOK =
  'r=$?; if [ -z "${__dsh_c-}" ]; then __dsh_c=1; printf "\\033[2J\\033[3J\\033[H"; fi; printf "\\033]1337;DSH;D;%d\\007" "$r"';
const children = [];

function realBash({ hook = true, prompt = 'dsh-test$ ' } = {}) {
  const home = mkdtempSync(join(tmpdir(), 'dsh-rc-home-'));
  const env = { ...process.env, HOME: home, TERM: 'xterm-256color', HISTCONTROL: '', PS1: prompt };
  if (hook) env.PROMPT_COMMAND = HOOK;
  else delete env.PROMPT_COMMAND;
  const child = spawn('bash', ['-c', 'exec bash --noprofile --norc -i 2>&1'], {
    env,
    stdio: ['pipe', 'pipe', 'ignore'],
  });
  children.push(child);
  const output = new PassThrough();
  child.stdout.on('data', (d) => output.write(d));
  const handle = {
    pid: child.pid,
    output,
    write: (text) => {
      child.stdin.write(text);
      return Promise.resolve();
    },
    terminate: async () => child.kill(),
    done: new Promise(() => {}),
  };
  const con = new Console(String(child.pid), handle, new PassThrough(), { argv: ['dsh-ssh'] });
  output.on('data', (chunk) => con.feed(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk))));
  return { con, child };
}

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

after(async () => {
  for (const child of children) {
    try {
      child.stdin.destroy();
      child.kill('SIGKILL');
    } catch {
      /* 已经退出 */
    }
  }
  await wait(100);
  for (const child of children) child.stdout?.destroy();
});

describe('真实 bash：OSC 完成检测', () => {
  it('普通命令返回退出码和输出；false 返回 1', async () => {
    const { con } = realBash();
    await wait(600);
    const ok = await con.run('echo HI', 3000);
    assert.equal(ok.status, 'done');
    assert.equal(ok.exitCode, 0);
    assert.match(ok.stdout, /HI/u);
    const bad = await con.run('false', 3000);
    assert.equal(bad.status, 'done');
    assert.equal(bad.exitCode, 1);
  });

  it('多行命令只在整段结束后才算完成（不会在第一行就返回）', async () => {
    const { con } = realBash();
    await wait(600);
    const started = Date.now();
    const res = await con.run('echo A\nsleep 0.25; echo B', 4000);
    assert.equal(res.status, 'done');
    assert.equal(res.exitCode, 0);
    assert.match(res.stdout, /A/u);
    assert.match(res.stdout, /B/u);
    assert.ok(Date.now() - started >= 220, '整段没跑完就返回了');
  });

  it('命令带 # 注释也能收到完成标记', async () => {
    const { con } = realBash();
    await wait(600);
    const res = await con.run('echo HI # note', 3000);
    assert.equal(res.status, 'done');
    assert.equal(res.exitCode, 0);
    assert.match(res.stdout, /HI/u);
  });

  it('远端没有预装钩子时会注入钩子（osc）', async () => {
    const { con } = realBash({ hook: false });
    await wait(600);
    const res = await con.run('echo INJECT', 4000);
    assert.equal(res.status, 'done');
    assert.equal(res.exitCode, 0);
    assert.match(res.stdout, /INJECT/u);
    assert.equal(con.framing, 'osc');
  });

  it('钩子被覆盖后先如实超时，下一条命令自动重装钩子', async () => {
    const { con } = realBash();
    await wait(600);
    assert.equal((await con.run('echo ONE', 3000)).status, 'done');
    const lost = await con.run('PROMPT_COMMAND=:; echo TWO', 1200);
    assert.equal(lost.status, 'timeout');
    assert.match(String(lost.note ?? ''), /结束标记/u);
    assert.equal(con.framing, 'unknown');
    await wait(200);
    const healed = await con.run('echo THREE', 4000);
    assert.equal(healed.status, 'done');
    assert.equal(healed.exitCode, 0);
    assert.match(healed.stdout, /THREE/u);
    assert.equal(con.framing, 'osc');
  });
});

describe('真实 bash：回退框架', () => {
  it('__dsh 函数框架支持普通命令、多行、注释和退出码', async () => {
    const { con } = realBash({ hook: false });
    con.autoInitAttempts = 99;
    await wait(400);
    assert.equal(await con.ensureSentinelFraming(), 'function');
    const ok = await con.run('echo FUNC', 3000);
    assert.equal(ok.status, 'done');
    assert.equal(ok.exitCode, 0);
    assert.match(ok.stdout, /FUNC/u);
    assert.equal((await con.run('false', 3000)).exitCode, 1);
    const multi = await con.run('echo A\nsleep 0.1; echo B', 3000);
    assert.equal(multi.status, 'done');
    assert.match(multi.stdout, /B/u);
    assert.equal((await con.run('echo HI # note', 3000)).status, 'done');
  });

  it('inline 框架（没有函数也没有钩子）也能结束带 # 注释和多行的命令', async () => {
    const { con } = realBash({ hook: false });
    con.autoInitAttempts = 99;
    await wait(400);
    con.framing = 'sentinel';
    const ok = await con.run('echo INLINE', 3000);
    assert.equal(ok.status, 'done');
    assert.equal(ok.exitCode, 0);
    assert.match(ok.stdout, /INLINE/u);
    assert.equal((await con.run('false', 3000)).exitCode, 1);
    assert.equal((await con.run('echo HI # note', 3000)).status, 'done');
    const multi = await con.run('echo A\nsleep 0.1; echo B', 3000);
    assert.equal(multi.status, 'done');
    assert.match(multi.stdout, /B/u);
  });
});
