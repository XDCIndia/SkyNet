/** Minimal RLP encoder for XDPoS V2 extraData in tests: 0x02 ‖ rlp([round, [[hash, qcRound, certifies], [sigs], gap]]). */
const enc = (x: Uint8Array | any[]): number[] => {
  const lenBytes = (n: number) => { const o: number[] = []; while (n > 0) { o.unshift(n & 255); n = Math.floor(n / 256); } return o; };
  if (x instanceof Uint8Array) {
    if (x.length === 1 && x[0]! < 0x80) return [x[0]!];
    return x.length < 56 ? [0x80 + x.length, ...x] : [0xb7 + lenBytes(x.length).length, ...lenBytes(x.length), ...x];
  }
  const body = x.flatMap(enc);
  return body.length < 56 ? [0xc0 + body.length, ...body] : [0xf7 + lenBytes(body.length).length, ...lenBytes(body.length), ...body];
};
const be = (n: number) => { const h = n.toString(16); return Uint8Array.from((h.length % 2 ? '0' + h : h).match(/../g)!.map((x) => parseInt(x, 16))); };

export function v2Extra(round: number, qcRound: number, certifies: number, sigLen = 65, sigs = 3): string {
  const qc = [[new Uint8Array(32).fill(7), be(qcRound), be(certifies)], Array.from({ length: sigs }, () => new Uint8Array(sigLen).fill(9)), be(1)];
  return '0x02' + Buffer.from(enc([be(round), qc])).toString('hex');
}
