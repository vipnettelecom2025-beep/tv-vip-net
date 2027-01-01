// TV-VIP-NET — servidor com portão de cliente VIPNET
// Node puro (sem framework): só libera a página da TV para quem está
// com o contrato em dia no SGP (consulta a API URA, igual ao APP-VIPNET).
// O token do SGP vive só nas variáveis de ambiente do Render.
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PORT = process.env.PORT || 3000;
const SGP_BASE = (process.env.SGP_BASE_URL || 'https://gmaxchapada.sgp.tsmx.app').replace(/\/+$/, '');
const SGP_TOKEN = process.env.SGP_TOKEN || '';
const SGP_APP = process.env.SGP_APP || 'APP-VIPNET';
const DIR = __dirname;
const SESSAO_MS = 6 * 60 * 60 * 1000; // 6 horas por aparelho

function configurado() { return Boolean(SGP_TOKEN); }

async function sgp(endpoint, params) {
  const body = new URLSearchParams({ token: SGP_TOKEN, app: SGP_APP, ...params });
  const resp = await fetch(SGP_BASE + endpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: body.toString(),
    signal: AbortSignal.timeout(20000)
  });
  const text = await resp.text();
  try { return JSON.parse(text); } catch (e) { return { raw: text }; }
}

function sendJson(res, status, obj) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(obj));
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let data = '';
    req.on('data', (c) => { data += c; if (data.length > 100000) req.destroy(); });
    req.on('end', () => {
      if (!data) return resolve({});
      try { resolve(JSON.parse(data)); } catch (e) { resolve({}); }
    });
    req.on('error', reject);
  });
}

// Contrato "em dia" = status sem marca de suspensão/cancelamento/bloqueio.
// O SGP suspende automaticamente quem atrasa, então o status é o sinal certo.
function emDia(c) {
  const s = String(c.contratoStatus ?? c.status ?? '').toLowerCase();
  if (!s) return true;
  return !/(suspens|cancelad|bloquead|inadimpl|cortad)/.test(s);
}

function assinar(payload) {
  const dados = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const mac = crypto.createHmac('sha256', SGP_TOKEN).update(dados).digest('base64url');
  return `${dados}.${mac}`;
}

function sessaoValida(req) {
  if (!configurado()) return null;
  const bruto = (req.headers.cookie || '').split(';').map((p) => p.trim()).find((p) => p.startsWith('tvsess='));
  if (!bruto) return null;
  const valor = decodeURIComponent(bruto.slice('tvsess='.length));
  const [dados, mac] = valor.split('.');
  if (!dados || !mac) return null;
  const esperado = crypto.createHmac('sha256', SGP_TOKEN).update(dados).digest('base64url');
  if (!crypto.timingSafeEqual(Buffer.from(mac), Buffer.from(esperado))) return null;
  try {
    const p = JSON.parse(Buffer.from(dados, 'base64url').toString());
    if (!p.e || Date.now() > p.e) return null;
    return p;
  } catch (e) { return null; }
}

async function apiEntrar(req, res) {
  if (!configurado()) return sendJson(res, 503, { erro: 'config', mensagem: 'Serviço em configuração. Tente novamente em instantes.' });
  const { identificador } = await readBody(req);
  const digitos = String(identificador || '').replace(/\D/g, '');
  if (digitos.length < 10) return sendJson(res, 400, { erro: 'entrada', mensagem: 'Digite um CPF ou telefone válido.' });
  try {
    let resp = await sgp('/api/ura/consultacliente/', { cpfcnpj: digitos });
    let contratos = (resp && resp.contratos) || [];
    if (!contratos.length) {
      resp = await sgp('/api/ura/consultacliente/', { telefone: digitos });
      contratos = (resp && resp.contratos) || [];
    }
    if (!contratos.length) return sendJson(res, 404, { erro: 'nao_encontrado', mensagem: 'Não encontrei esse CPF ou telefone no cadastro da VIPNET.' });
    const liberado = contratos.find(emDia);
    if (!liberado) {
      return sendJson(res, 403, {
        erro: 'bloqueado',
        mensagem: 'Seu contrato não está em dia no momento, por isso a TV fica pausada. Regularize no APP-VIPNET que ela volta sozinha.',
        appUrl: 'https://app-vipnet.onrender.com'
      });
    }
    const nome = liberado.clienteNome ?? liberado.nome ?? liberado.razaoSocial ?? '';
    const valor = assinar({ n: nome, e: Date.now() + SESSAO_MS });
    res.writeHead(200, {
      'Content-Type': 'application/json; charset=utf-8',
      'Set-Cookie': `tvsess=${encodeURIComponent(valor)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${SESSAO_MS / 1000}`
    });
    return res.end(JSON.stringify({ ok: true, nome }));
  } catch (e) {
    return sendJson(res, 502, { erro: 'sgp', mensagem: 'Não consegui falar com o sistema agora. Tente de novo em instantes.' });
  }
}

function apiSair(req, res) {
  res.writeHead(200, {
    'Content-Type': 'application/json; charset=utf-8',
    'Set-Cookie': 'tvsess=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0'
  });
  res.end(JSON.stringify({ ok: true }));
}

const zlib = require('zlib');

function servirArquivo(req, res, nome, tipo) {
  const file = path.join(DIR, nome);
  if (!fs.existsSync(file)) { res.writeHead(404); return res.end('Não encontrado'); }
  const bruto = fs.readFileSync(file);
  // HTML comprimido: a página chega bem mais rápido na internet do cliente.
  if (tipo.startsWith('text/html') && /\bgzip\b/.test(req.headers['accept-encoding'] || '')) {
    res.writeHead(200, { 'Content-Type': tipo, 'Cache-Control': 'no-cache', 'Content-Encoding': 'gzip' });
    return res.end(zlib.gzipSync(bruto));
  }
  res.writeHead(200, { 'Content-Type': tipo, 'Cache-Control': 'no-cache' });
  res.end(bruto);
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  const caminho = url.pathname;
  if (req.method === 'POST' && caminho === '/api/entrar') {
    try { await apiEntrar(req, res); } catch (e) { sendJson(res, 500, { erro: 'interno', mensagem: 'Erro interno. Tente novamente.' }); }
    return;
  }
  if (req.method === 'POST' && caminho === '/api/sair') return apiSair(req, res);
  if (req.method !== 'GET' && req.method !== 'HEAD') { res.writeHead(405); return res.end(); }
  // Ícones como arquivos de verdade, sem login: o iPhone só usa no atalho
  // da tela inicial quando o ícone tem endereço próprio (data URI ele ignora).
  const ICONES = {
    '/apple-touch-icon.png': 'icon-180.png',
    '/apple-touch-icon-precomposed.png': 'icon-180.png',
    '/icon-180.png': 'icon-180.png',
    '/icon-wifi-180.png': 'icon-180.png',
    '/icon-wifi-512.png': 'icon-512.png',
    '/app-netflix.png': 'app-netflix.png',
    '/app-globoplay.png': 'app-globoplay.png',
    '/app-sbt.png': 'app-sbt.png',
    '/app-bandplay.png': 'app-bandplay.png',
    '/app-recordplus.png': 'app-recordplus.png',
    '/app-youtube.png': 'app-youtube.png',
    '/icon-512.png': 'icon-512.png',
    '/favicon.png': 'icon-512.png',
    '/favicon.ico': 'icon-180.png'
  };
  if (ICONES[caminho]) {
    res.writeHead(200, { 'Content-Type': 'image/png', 'Cache-Control': 'public, max-age=604800' });
    return res.end(fs.readFileSync(path.join(DIR, ICONES[caminho])));
  }
  // Cartazes dos filmes e series (JPEG), publicos como os icones dos apps.
  const CARTAZES = new Set([
    'filme-bbb.jpg',
    'filme-sintel.jpg',
    'filme-tos.jpg',
    'filme-ed.jpg',
    'filme-hgf.jpg',
    'filme-notld.jpg',
    'filme-plan9.jpg',
    'filme-charade.jpg',
    'filme-star.jpg',
    'filme-mclintock.jpg',
    'filme-kansas.jpg',
    'serie-ranger.jpg',
    'filme-lastman.jpg',
    'serie-bonanza.jpg',
    'filme-hitchhiker.jpg',
    'filme-suddenly.jpg',
    'filme-fastfurious.jpg',
    'filme-beatdevil.jpg',
    'filme-hwbynight.jpg',
    'filme-bigcombo.jpg',
    'filme-stranger.jpg',
    'filme-terror.jpg',
    'filme-impact.jpg',
    'filme-detour.jpg',
    'filme-scarlet.jpg',
    'filme-rawdeal.jpg',
    'filme-indestructible.jpg',
    'filme-transparent.jpg',
    'filme-angelbadman.jpg',
    'filme-santafe.jpg',
    'filme-bluesteel.jpg',
    'filme-utah.jpg',
    'filme-outlaw.jpg',
    'filme-creature.jpg',
    'filme-bagdad.jpg',
    'filme-zorro.jpg',
    'filme-blackpirate.jpg',
    'filme-ironmask.jpg',
    'filme-donq.jpg',
    'filme-musketeers.jpg',
    'filme-lostworld.jpg',
    'filme-tarzan.jpg',
    'filme-mohicans.jpg',
    'filme-wings.jpg',
  ]);
  if (CARTAZES.has(caminho.slice(1))) {
    res.writeHead(200, { 'Content-Type': 'image/jpeg', 'Cache-Control': 'public, max-age=604800' });
    return res.end(fs.readFileSync(path.join(DIR, caminho.slice(1))));
  }
  if (caminho === '/sw.js') return servirArquivo(req, res, 'sw.js', 'application/javascript; charset=utf-8');
  if (caminho === '/entrar') return servirArquivo(req, res, 'login.html', 'text/html; charset=utf-8');
  // Página da TV: só com sessão válida de cliente em dia.
  if (sessaoValida(req)) return servirArquivo(req, res, 'index.html', 'text/html; charset=utf-8');
  return servirArquivo(req, res, 'login.html', 'text/html; charset=utf-8');
});

server.listen(PORT, () => console.log(`TV-VIP-NET no ar na porta ${PORT} (SGP ${configurado() ? 'configurado' : 'SEM token — modo configuração'})`));
