// Sofia reserva (Hugging Face Spaces, grátis).
// Fica ligada 24 h. Enquanto o PC do Pedro manda "batidas" (a cada minuto), ela fica quieta.
// Se o PC some por mais de 3 minutos, ela entra no Discord no lugar da Sofia do PC:
// conversa (IA grátis do Groq/Gemini), lembra das memórias e dispara os lembretes.
// Quando o PC volta, ela sai do Discord sozinha (nunca as duas ao mesmo tempo).
const http = require('http');
const crypto = require('crypto');
const { Client, GatewayIntentBits, Partials } = require('discord.js');

const PORTA = Number(process.env.PORT || 7860);
const SENHA = process.env.RESERVA_TOKEN || '';
const TOKEN_DISCORD = process.env.DISCORD_BOT_TOKEN || '';
const SEM_PC_DEPOIS = 3 * 60 * 1000;

let ultimaBatida = 0;
let estadoPC = { donoId: process.env.DONO_ID || '', memoria: [], lembretes: [] };
const disparados = new Set();       // lembretes que a reserva já avisou (o PC apaga na próxima batida)
const historico = new Map();        // canal -> últimas mensagens
let client = null, ligando = false;

const log = (...a) => console.log(new Date().toISOString(), ...a);

// ---------------- IA (grátis): Groq e, se falhar, Gemini ----------------
function persona() {
  const mem = estadoPC.memoria.slice(0, 40).map((m) => `- ${m}`).join('\n');
  return [
    'Você é a Sofia, assistente do Pedro (chame ele de "chefe"). Fale português do Brasil, curto, simpático e direto.',
    'AGORA você está no MODO RESERVA: o PC do Pedro está desligado, então você NÃO consegue ver a tela, abrir programas, clicar, mexer em arquivos nem usar o Claude.',
    'Se pedirem algo do PC, diga com carinho que faz quando o PC ligar. Conversar, explicar, ajudar com dúvidas e lembrar de coisas você consegue.',
    'Não invente que fez algo que não fez.',
    mem ? `O que você sabe do Pedro:\n${mem}` : ''
  ].filter(Boolean).join('\n');
}

async function groq(mensagens) {
  const r = await fetch('https://api.groq.com/openai/v1/chat/completions', {
    method: 'POST',
    headers: { Authorization: `Bearer ${process.env.GROQ_API_KEY}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: process.env.GROQ_MODEL || 'llama-3.3-70b-versatile', messages: mensagens, temperature: 0.6, max_tokens: 700 })
  });
  const d = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(`Groq ${r.status}: ${d.error?.message || ''}`);
  return d.choices?.[0]?.message?.content?.trim() || '';
}

async function gemini(mensagens) {
  const sistema = mensagens.find((m) => m.role === 'system')?.content || '';
  const contents = mensagens.filter((m) => m.role !== 'system').map((m) => ({ role: m.role === 'assistant' ? 'model' : 'user', parts: [{ text: m.content }] }));
  const r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${process.env.GEMINI_MODEL || 'gemini-3.8-flash'}:generateContent`, {
    method: 'POST',
    headers: { 'x-goog-api-key': process.env.GEMINI_API_KEY, 'Content-Type': 'application/json' },
    body: JSON.stringify({ systemInstruction: { parts: [{ text: sistema }] }, contents })
  });
  const d = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(`Gemini ${r.status}: ${d.error?.message || ''}`);
  return d.candidates?.[0]?.content?.parts?.map((p) => p.text || '').join('').trim() || '';
}

async function responder(canalId, texto) {
  if (estadoPC.somenteLocal !== false) return 'Estou no modo Lia e preciso que o PC esteja ligado para responder.';
  const h = historico.get(canalId) || [];
  h.push({ role: 'user', content: texto });
  const mensagens = [{ role: 'system', content: persona() }, ...h.slice(-12)];
  let resposta = '';
  try { if (process.env.GROQ_API_KEY) resposta = await groq(mensagens); } catch (e) { log('groq falhou', e.message); }
  if (!resposta) { try { if (process.env.GEMINI_API_KEY) resposta = await gemini(mensagens); } catch (e) { log('gemini falhou', e.message); } }
  if (!resposta) resposta = 'Chefe, estou no modo reserva e as IAs grátis não responderam agora. Tenta de novo daqui a pouco.';
  h.push({ role: 'assistant', content: resposta });
  historico.set(canalId, h.slice(-20));
  return resposta;
}

// ---------------- Discord (só quando o PC está desligado) ----------------
async function entrarNoDiscord() {
  if (client || ligando || !TOKEN_DISCORD) return;
  ligando = true;
  const c = new Client({
    intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMessages, GatewayIntentBits.MessageContent, GatewayIntentBits.DirectMessages],
    partials: [Partials.Channel]
  });
  c.on('messageCreate', async (msg) => {
    try {
      if (msg.author.bot) return;
      const privado = !msg.guild;
      const doDono = estadoPC.donoId && msg.author.id === estadoPC.donoId;
      const marcou = msg.mentions.has(c.user);
      if (privado ? !doDono : !marcou) return;
      const texto = msg.content.replace(/<@!?\d+>/g, '').trim();
      if (!texto) return;
      await msg.channel.sendTyping().catch(() => {});
      const r = await responder(msg.channel.id, texto);
      await msg.reply(`${r}`.slice(0, 1990));
    } catch (e) { log('erro na mensagem', e.message); }
  });
  try {
    await c.login(TOKEN_DISCORD);
    client = c;
    log('PC desligado: a reserva entrou no Discord como', c.user?.tag);
    c.user?.setPresence({ activities: [{ name: 'modo reserva (PC desligado)' }], status: 'idle' });
  } catch (e) {
    log('não consegui entrar no Discord', e.message);
    c.destroy();
  } finally { ligando = false; }
}

async function sairDoDiscord() {
  if (!client) return;
  const c = client; client = null;
  await c.destroy();
  log('PC voltou: a reserva saiu do Discord');
}

// ---------------- lembretes que vencem com o PC desligado ----------------
async function conferirLembretes() {
  if (!client || !estadoPC.donoId) return;
  const agora = Date.now();
  for (const l of estadoPC.lembretes) {
    if (disparados.has(l.id) || typeof l.em !== 'number' || l.em > agora) continue;
    try {
      const dono = await client.users.fetch(estadoPC.donoId);
      await dono.send(`⏰ **Lembrete:** ${l.texto}`);
      disparados.add(l.id);
      log('lembrete avisado', l.id);
    } catch (e) { log('lembrete falhou', e.message); }
  }
}

// vigia: decide se a reserva entra ou sai do Discord
setInterval(() => {
  const pcLigado = Date.now() - ultimaBatida < SEM_PC_DEPOIS;
  if (pcLigado) sairDoDiscord(); else entrarNoDiscord();
  conferirLembretes();
}, 20 * 1000);

// ---------------- site: batida do PC e "cutucão" do cron ----------------
function senhaCerta(req) {
  const s = String(req.headers['x-reserva-token'] || '');
  return SENHA && s.length === SENHA.length && crypto.timingSafeEqual(Buffer.from(s), Buffer.from(SENHA));
}

http.createServer((req, res) => {
  const responderJson = (codigo, d) => { res.writeHead(codigo, { 'Content-Type': 'application/json; charset=utf-8' }); res.end(JSON.stringify(d)); };
  if (req.method === 'GET') {
    // o cron-job.org bate aqui para o Space não dormir
    return responderJson(200, { ok: true, somenteLocal: estadoPC.somenteLocal !== false, pcLigado: Date.now() - ultimaBatida < SEM_PC_DEPOIS, reservaNoDiscord: Boolean(client) });
  }
  if (req.method !== 'POST' || req.url !== '/batida') return responderJson(404, { erro: 'não existe' });
  if (!senhaCerta(req)) return responderJson(401, { erro: 'senha errada' });
  let corpo = '';
  req.on('data', (c) => { corpo += c; if (corpo.length > 500000) req.destroy(); });
  req.on('end', async () => {
    try {
      const d = JSON.parse(corpo || '{}');
      ultimaBatida = Date.now();
      estadoPC = {
        somenteLocal: d.somenteLocal !== false,
        donoId: String(d.donoId || estadoPC.donoId || ''),
        memoria: Array.isArray(d.memoria) ? d.memoria.map(String).slice(0, 200) : estadoPC.memoria,
        lembretes: Array.isArray(d.lembretes) ? d.lembretes : estadoPC.lembretes
      };
      await sairDoDiscord(); // o PC está ligado: a reserva sai na hora
      const avisados = [...disparados];
      // o PC confirmou que recebeu: pode esquecer os que já não estão mais na lista dele
      for (const id of avisados) if (!estadoPC.lembretes.some((l) => l.id === id)) disparados.delete(id);
      responderJson(200, { ok: true, disparados: avisados });
    } catch (e) { responderJson(400, { erro: e.message }); }
  });
}).listen(PORTA, () => log(`Sofia reserva ouvindo na porta ${PORTA}`));
