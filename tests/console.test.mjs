/**
 * Console 命令通道测试：用一个"假远端 shell"喂 PTY 字节流，验证 OSC 哨兵、
 * 回显剥离、退出码、超时与认证期拒写。不需要 ssh，也不需要真 PTY。
 */
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { describe, it } from 'node:test';

process.env.DSH_REMOTE_CONSOLE_DIR = mkdtempSync(join(tmpdir(), 'dsh-rc-console-'));
process.env.DSH_RC_NO_CLEAR = '1';

const { __testing } = await import('../lib/index.js');
const { Console, ensureDirs } = __testing;

ensureDirs();

const D_MARK = (code) => `\x1b]1337;DSH;D;${code}\x07`;

/**
 * 假远端 shell：收到一行命令后回显、产生输出、发 D 事件（退出码）。
 * 它只在测试进程里模拟 shell 行为，不执行任何真实命令。
 */
function fakeShell() {
  const output = new PassThrough();
  const emit = (text) => output.write(Buffer.from(text, 'utf8'));
  const shell = {
    output,
    writes: [],
    async write(text) {
      shell.writes.push(text);
      // 初始化写进来的 stty / PROMPT_COMMAND / clear：只回一个提示符 D 事件
      const line = text.replace(/\r$/, '');
      const command = line.startsWith(' ') ? line.slice(1) : undefined;
      if (command === undefined || command.startsWith('stty') || command.includes('PROMPT_COMMAND')) {
        emit(D_MARK(0));
        return;
      }
      queueMicrotask(() => {
        if (command.startsWith('echo ')) {
          emit(`${line}\r\n${command.slice(5)}\r\n`);
          emit(D_MARK(0));
          return;
        }
        if (command === 'false') {
          emit(`${line}\r\n`);
          emit(D_MARK(1));
          return;
        }
        if (/^exit\s+(\d+)/u.test(command)) {
          emit(`${line}\r\n`);
          emit(D_MARK(Number(/^exit\s+(\d+)/u.exec(command)[1])));
          return;
        }
        if (command.startsWith('sleep ')) return; // 永不返回：测超时
        emit(`${line}\r\n`);
        emit(D_MARK(0));
      });
    },
  };
  return shell;
}

function makeConsole() {
  const shell = fakeShell();
  const handle = {
    pid: 4321,
    output: shell.output,
    write: (text) => shell.write(text),
    terminate: async () => {},
    done: new Promise(() => {}),
  };
  const console = new Console('4321', handle, new PassThrough(), { argv: ['dsh-ssh'] });
  shell.output.on('data', (chunk) => console.feed(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk))));
  return { console, shell };
}

describe('Console.run（OSC 哨兵路径）', () => {
  it('返回 stdout 与退出码，并剥掉回显', async () => {
    const { console } = makeConsole();
    const result = await console.run('echo HI', 3000);
    assert.equal(result.status, 'done');
    assert.equal(result.exitCode, 0);
    assert.equal(result.stdout.trim(), 'HI');
  });

  it('非零退出码原样返回', async () => {
    const { console } = makeConsole();
    const result = await console.run('false', 3000);
    assert.equal(result.status, 'done');
    assert.equal(result.exitCode, 1);
  });

  it('exit N 的退出码不被吞掉', async () => {
    const { console } = makeConsole();
    const result = await console.run('exit 7', 3000);
    assert.equal(result.status, 'done');
    assert.equal(result.exitCode, 7);
  });

  it('超时返回 timeout 而不是猜完成', async () => {
    const { console } = makeConsole();
    const result = await console.run('sleep 10', 200);
    assert.equal(result.status, 'timeout');
    assert.equal(result.exitCode, null);
  });

  it('认证提示期间拒绝写入', async () => {
    const { console } = makeConsole();
    console.feed(Buffer.from("user@host's password: "));
    await assert.rejects(() => console.run('id', 1000), /AUTH_REQUIRED/u);
  });

  it('PTY 结束后拒绝写入', async () => {
    const { console } = makeConsole();
    console.ended = true;
    await assert.rejects(() => console.run('id', 1000), /CONSOLE_CLOSED/u);
  });
});

describe('完成标记的健壮性（跨 chunk / 多行 / 回退）', () => {
  it('D 标记被切在两个 chunk 之间时仍然识别完成', async () => {
    const mark = D_MARK(0);
    for (let cut = 1; cut < mark.length; cut += 1) {
      const output = new PassThrough();
      const emit = (text) => output.write(Buffer.from(text, 'utf8'));
      let hold = false;
      const shell = {
        output,
        write(text) {
          const line = text.replace(/\r$/, '');
          const command = line.startsWith(' ') ? line.slice(1) : undefined;
          if (command === undefined || command.startsWith('stty') || command.includes('PROMPT_COMMAND')) {
            emit(mark);
            return Promise.resolve();
          }
          queueMicrotask(() => {
            hold = true;
            // 输出 + D 标记的前半段落在第一个 chunk，后半段落在第二个 chunk
            emit(`${line}\r\nHI\r\n${mark.slice(0, cut)}`);
            setTimeout(() => {
              hold = false;
              emit(mark.slice(cut));
            }, 10);
          });
          return Promise.resolve();
        },
      };
      const handle = { pid: 4321, output, write: (t) => shell.write(t), terminate: async () => {}, done: new Promise(() => {}) };
      const con = new Console('4321', handle, new PassThrough(), { argv: ['dsh-ssh'] });
      output.on('data', (chunk) => con.feed(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk))));
      emit(mark);
      const res = await con.run('echo HI', 400);
      assert.equal(res.status, 'done', `D 标记在切分点 ${cut} 丢失`);
      assert.equal(res.exitCode, 0);
      assert.equal(hold, false);
    }
  });

  it('多行命令包成 { ... } 复合命令，单行保持不变', () => {
    const { frameCommandText } = __testing;
    assert.equal(frameCommandText('echo hi'), 'echo hi');
    assert.equal(frameCommandText('echo hi\n'), 'echo hi');
    assert.equal(frameCommandText(''), 'true');
    assert.equal(frameCommandText('echo a\necho b'), '{\necho a\necho b\n}');
    assert.equal(frameCommandText('cat <<EOF\nhi\nEOF\n'), '{\ncat <<EOF\nhi\nEOF\n}');
  });

  it('多行命令的回显跳过整块（含 PS2 续行和收尾的 }）', () => {
    const { echoSkipBlock } = __testing;
    const framed = '{\necho a\necho b\n}';
    const captured = ` {\r\n> echo a\r\n> echo b\r\n> }\r\nA\r\nB\r\n`;
    const at = echoSkipBlock(captured, framed);
    assert.ok(at > 0);
    assert.equal(captured.slice(at), 'A\r\nB\r\n');
  });

  it('inline 回退的尾标记独立成行，不会被 # 注释吞掉', () => {
    const { inlineFramed } = __testing;
    const lines = inlineFramed('echo HI # note', 'abcd1234').split('\n');
    assert.match(lines[0], /DSH;B;abcd1234/);
    assert.equal(lines[1], '{ echo HI # note');
    assert.equal(lines[2], '}');
    assert.match(lines[3], /^r=\$\?; printf .*DSH;E;abcd1234;%d/);
  });
});
