// 原始 Minecraft 状态查询（不依赖任何第三方库）
// 用法: node tools/status-ping.js <host> <port>
const net = require('net');

function varInt(n) {
  const out = [];
  let v = n >>> 0;
  do {
    let b = v & 0x7f;
    v >>>= 7;
    if (v !== 0) b |= 0x80;
    out.push(b);
  } while (v !== 0);
  return Buffer.from(out);
}

function readVarInt(buf, offset) {
  let value = 0, size = 0, byte;
  do {
    if (offset + size >= buf.length) return null;
    byte = buf[offset + size];
    value |= (byte & 0x7f) << (7 * size);
    size++;
    if (size > 5) throw new Error('VarInt too big');
  } while (byte & 0x80);
  return { value, size };
}

const host = process.argv[2] || 'mc.ws01.ltd';
const port = Number(process.argv[3] || 25565);

const sock = net.createConnection({ host, port });
sock.setTimeout(8000);

const writeString = (s) => {
  const b = Buffer.from(s, 'utf8');
  return Buffer.concat([varInt(b.length), b]);
};

sock.on('connect', () => {
  const hostBuf = writeString(host);
  const portBuf = Buffer.alloc(2);
  portBuf.writeUInt16BE(port);
  const payload = Buffer.concat([
    varInt(0x00),          // packet id: handshake
    varInt(769),           // protocol version (arbitrary for status)
    hostBuf,
    portBuf,
    varInt(0x01),          // next state: status
  ]);
  sock.write(Buffer.concat([varInt(payload.length), payload]));
  const req = Buffer.concat([varInt(0x00)]);
  sock.write(Buffer.concat([varInt(req.length), req]));
});

let acc = Buffer.alloc(0);
sock.on('data', (d) => {
  acc = Buffer.concat([acc, d]);
  const len = readVarInt(acc, 0);
  if (!len) return;
  const total = len.size + len.value;
  if (acc.length < total) return;
  const body = acc.subarray(len.size, total);
  const id = readVarInt(body, 0);
  const slen = readVarInt(body, id.size);
  const json = body.subarray(id.size + slen.size, id.size + slen.size + slen.value).toString('utf8');
  const info = JSON.parse(json);
  console.log(JSON.stringify({
    version: info.version,
    players: info.players,
    description: typeof info.description === 'string' ? info.description : JSON.stringify(info.description),
    enforcesSecureChat: info.enforcesSecureChat,
    favicon: info.favicon ? '(present)' : undefined,
  }, null, 2));
  sock.end();
  process.exit(0);
});

sock.on('timeout', () => { console.error('timeout'); process.exit(2); });
sock.on('error', (e) => { console.error('error:', e.message); process.exit(1); });
