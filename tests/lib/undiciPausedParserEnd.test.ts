// @vitest-environment node
import { spawnSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';

// GHSA-h5rf-4xrf-76mc (CVE-2026-141997): undici の HTTP/1.1 の client は、応答の本文が読まれずに溜まって parser が
// 止まっている間に相手が接続を閉じると、socket の 'end' の中で assert(!this.paused) に落ちる。この例外は promise にも
// 'error' にも乗らないので捕まえられず、Node のプロセスごと終わる (6.26.0〜6.29.1。修正は 6.29.2)。
//
// OpenPay で出品者や利用者が選べる URL を取りに行く fetchSsrfSafe (lib/x402/moderation.ts) は npm の undici を使う。
// isFreelyAccessible は status だけを見て本文を読まず、OG のアバターの取得は Content-Type が合わなければ本文を読まずに
// 返るので、条件がそのまま当たる。登録・編集・毎時の再検証 (cron)・OG 画像の関数が、相手の応答 1 つで落ちる。
//
// 入っている undici がこの応答でプロセスを落とさないことを、実物で確かめる。落ちるのは捕まえられない例外なので、
// vitest の worker の中では試さず、子プロセスで動かして終了コードと出力を見る (繋ぐ先は子プロセスの中の 127.0.0.1 だけ)。
// fetchSsrfSafe そのものは 127.0.0.1 への接続を拒むので、同じ undici の fetch を直接呼ぶ。
const CHILD = `
const net = require('node:net');
const { fetch } = require('undici');
const BODY = Buffer.alloc(64 * 1024, 0x61);
const server = net.createServer((socket) => {
  socket.on('error', () => {});
  socket.once('data', () => {
    socket.write('HTTP/1.1 200 OK\\r\\nContent-Length: ' + BODY.length + '\\r\\nConnection: close\\r\\n\\r\\n');
    socket.write(BODY);
    socket.end();
  });
});
server.listen(0, '127.0.0.1', async () => {
  const res = await fetch('http://127.0.0.1:' + server.address().port + '/', { redirect: 'manual' });
  await new Promise((resolve) => setTimeout(resolve, 1000));
  console.log('status=' + res.status + ' survived');
  server.close();
  process.exit(0);
});
`;

describe('undici: 本文を読まない応答の後で接続を閉じられても、プロセスが落ちない (GHSA-h5rf-4xrf-76mc)', () => {
  it('64KiB の本文と Connection: close の応答を、本文を読まずに置いても生き残る', () => {
    const child = spawnSync(process.execPath, ['-e', CHILD], { cwd: process.cwd(), timeout: 20_000, encoding: 'utf8' });
    expect(child.stderr).not.toContain('AssertionError');
    expect(child.stdout.trim()).toBe('status=200 survived');
    expect(child.status).toBe(0);
  }, 30_000);
});
