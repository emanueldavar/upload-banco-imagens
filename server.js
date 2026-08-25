'use strict';

const express    = require('express');
const multer     = require('multer');
const cors       = require('cors');
const path       = require('path');
const fs         = require('fs');
const sharp      = require('sharp');
const { v4: uuidv4 } = require('uuid');

const app  = express();
const PORT = process.env.PORT || 3001;

// Pasta onde os uploads ficam salvos (volume persistente)
const UPLOADS_DIR = process.env.UPLOADS_DIR || path.join(__dirname, 'uploads');

// Garante que a pasta existe
if (!fs.existsSync(UPLOADS_DIR)) fs.mkdirSync(UPLOADS_DIR, { recursive: true });

// ── OTIMIZAÇÃO DE IMAGEM (redimensionar + comprimir) ────────────
// Fotos de celular/WhatsApp chegam em 2000-4000px de lado — nenhuma LP
// exibe isso em tamanho real, então esse tamanho só deixa o carregamento
// mais lento sem ganho visual nenhum. MAX_DIM cobre com folga até telas
// 4K (o navegador ainda reduz na exibição).
const MAX_DIM = 1920;
// Só mexe nesses formatos — SVG (vetor) e GIF (pode ser animado) ficam
// de fora de propósito, pra nunca arriscar quebrar uma logo vetorial ou
// uma animação.
const OTIMIZAVEIS = new Set(['image/jpeg', 'image/png', 'image/webp']);

// Redimensiona (só reduz, nunca aumenta) e recomprime o arquivo já salvo
// pelo multer, sobrescrevendo o mesmo caminho — a URL não muda.
// PNG usa recompressão SEM PERDA (só reempacota os mesmos pixels de forma
// mais compacta, sem quantizar paleta) de propósito: é o formato mais
// usado pra logo com transparência/texto fino, não vale arriscar
// degradar visualmente por causa de alguns KB a mais.
// JPEG/WebP usam qualidade 82 (perda imperceptível a olho nu, ganho de
// tamanho grande — é o caso real das fotos de loja/produto).
// Nunca derruba o upload: se a otimização falhar por qualquer motivo
// (arquivo corrompido, formato inesperado), o arquivo original enviado
// continua valendo — só loga o aviso.
async function otimizarImagem(filePath, mimetype) {
  if (!OTIMIZAVEIS.has(mimetype)) return null;
  try {
    const meta = await sharp(filePath, { failOn: 'none' }).metadata();
    const maiorLado = Math.max(meta.width || 0, meta.height || 0);

    let pipeline = sharp(filePath, { failOn: 'none' });
    if (maiorLado > MAX_DIM) {
      pipeline = pipeline.resize({ width: MAX_DIM, height: MAX_DIM, fit: 'inside', withoutEnlargement: true });
    }
    if (mimetype === 'image/jpeg')      pipeline = pipeline.jpeg({ quality: 82, mozjpeg: true });
    else if (mimetype === 'image/webp') pipeline = pipeline.webp({ quality: 82 });
    else if (mimetype === 'image/png')  pipeline = pipeline.png({ compressionLevel: 9, effort: 8 });

    const buffer = await pipeline.toBuffer();
    const tamanhoOriginal = fs.statSync(filePath).size;
    // Só sobrescreve se realmente ficou menor — nunca piora o arquivo original
    if (buffer.length < tamanhoOriginal) {
      fs.writeFileSync(filePath, buffer);
      return buffer.length;
    }
    return tamanhoOriginal;
  } catch (err) {
    console.warn('[otimizarImagem] falhou, mantendo original:', err.message);
    return null;
  }
}

// CORS — permite acesso do domínio do ONE LINE
const ALLOWED_ORIGINS = (process.env.ALLOWED_ORIGINS || '*').split(',');
app.use(cors({
  origin: (origin, cb) => {
    if (!origin || ALLOWED_ORIGINS.includes('*') || ALLOWED_ORIGINS.includes(origin)) {
      cb(null, true);
    } else {
      cb(new Error('CORS bloqueado: ' + origin));
    }
  }
}));

app.use(express.json());

// Servir arquivos de upload como estáticos
// Acessa via: https://imagens.seudominio.com/uploads/cliente/arquivo.jpg
//
// Cache moderado (6h), não "imutável"/1 ano: o endpoint /substituir (abaixo)
// permite trocar o conteúdo de uma imagem mantendo a MESMA url — de
// propósito, pra não quebrar links já colados em LPs publicadas. Um cache
// muito longo faria uma edição (ex: logo recortada de novo) ficar presa
// com a versão antiga por meses pra quem já visitou antes. 6h já elimina a
// maior parte do re-download repetido (o problema real de performance)
// sem esse risco — se um dia toda referência a essas imagens passar a
// incluir um parâmetro de versão (?v=...), aí sim dá pra alongar isso com
// segurança.
app.use('/uploads', express.static(UPLOADS_DIR, { maxAge: '6h' }));

// Multer: armazena por cliente
const storage = multer.diskStorage({
  destination(req, file, cb) {
    // req.query está disponível antes do multer processar o body
    const cliente = (req.query.cliente || req.body.cliente || 'sem-cliente')
      .replace(/[^a-zA-Z0-9_\-]/g, '_').toLowerCase();
    const dir = path.join(UPLOADS_DIR, cliente);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    cb(null, dir);
  },
  filename(req, file, cb) {
    const ext  = path.extname(file.originalname);
    const base = path.basename(file.originalname, ext)
      .replace(/[^a-zA-Z0-9_\-]/g, '_').toLowerCase();
    cb(null, `${base}_${Date.now()}${ext}`);
  }
});

const upload = multer({
  storage,
  limits: { fileSize: 20 * 1024 * 1024 }, // 20 MB por arquivo
  fileFilter(req, file, cb) {
    if (!file.mimetype.startsWith('image/')) {
      return cb(new Error('Apenas imagens são permitidas.'));
    }
    cb(null, true);
  }
});

// DB em arquivo JSON simples (fica dentro do volume persistente)
const DB_FILE = process.env.DB_FILE || path.join(UPLOADS_DIR, '_db.json');

function loadDB() {
  try { return JSON.parse(fs.readFileSync(DB_FILE, 'utf8')); }
  catch { return []; }
}
function saveDB(data) {
  fs.writeFileSync(DB_FILE, JSON.stringify(data, null, 2));
}

// ── ROTAS ────────────────────────────────────────────────────

// GET /api/imagens?cliente=xxx
app.get('/api/imagens', (req, res) => {
  let db = loadDB();
  const { cliente } = req.query;
  if (cliente) db = db.filter(i => i.cliente === cliente);
  res.json(db);
});

// POST /api/imagens/upload
app.post('/api/imagens/upload', upload.single('file'), async (req, res) => {
  if (!req.file) return res.status(400).json({ erro: 'Nenhum arquivo enviado.' });

  const tamanhoOtimizado = await otimizarImagem(req.file.path, req.file.mimetype);

  const BASE_URL = process.env.BASE_URL || `http://localhost:${PORT}`;
  const cliente  = (req.query.cliente || req.body.cliente || 'sem-cliente').replace(/[^a-zA-Z0-9_\-]/g, '_').toLowerCase();
  const url      = `${BASE_URL}/uploads/${cliente}/${req.file.filename}`;

  const registro = {
    id:        uuidv4(),
    nome:      req.file.originalname,
    cliente:   cliente,
    url:       url,
    tamanho:   tamanhoOtimizado || req.file.size,
    criado_at: new Date().toISOString()
  };

  const db = loadDB();
  db.push(registro);
  saveDB(db);

  res.json({ url: registro.url, nome: registro.nome, id: registro.id });
});

// Multer específico pra SUBSTITUIR uma imagem existente: em vez de gerar
// um nome novo com timestamp, reaproveita o nome de arquivo já salvo no
// registro (mesmo id) — assim a URL nunca muda, só o conteúdo do arquivo.
const storageSubstituir = multer.diskStorage({
  destination(req, file, cb) {
    const db   = loadDB();
    const item = db.find(i => i.id === req.params.id);
    if (!item) return cb(new Error('Imagem não encontrada.'));
    req._itemOriginal = item;
    const dir = path.join(UPLOADS_DIR, item.cliente);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    cb(null, dir);
  },
  filename(req, file, cb) {
    // mesmo nome de arquivo de sempre (basename da URL já salva)
    cb(null, path.basename(req._itemOriginal.url));
  }
});
const uploadSubstituir = multer({
  storage: storageSubstituir,
  limits: { fileSize: 20 * 1024 * 1024 },
  fileFilter(req, file, cb) {
    if (!file.mimetype.startsWith('image/')) {
      return cb(new Error('Apenas imagens são permitidas.'));
    }
    cb(null, true);
  }
});

// PUT /api/imagens/:id/substituir — sobrescreve o arquivo físico no mesmo
// caminho (mesmo nome), mantendo id/url/nome/cliente intactos no registro.
// Usado pelo botão "Substituir original" do modal de Otimizar, pra a URL
// nunca mudar (evita quebrar links já colados em LPs publicadas).
app.put('/api/imagens/:id/substituir', (req, res, next) => {
  // checa existência ANTES do multer processar o upload, pra devolver 404
  // limpo em vez de deixar o erro do destination() do multer estourar 500
  const db = loadDB();
  if (!db.some(i => i.id === req.params.id)) {
    return res.status(404).json({ erro: 'Imagem não encontrada.' });
  }
  next();
}, uploadSubstituir.single('file'), async (req, res) => {
  if (!req.file) return res.status(400).json({ erro: 'Nenhum arquivo enviado.' });

  const tamanhoOtimizado = await otimizarImagem(req.file.path, req.file.mimetype);

  const db  = loadDB();
  const idx = db.findIndex(i => i.id === req.params.id);
  if (idx === -1) return res.status(404).json({ erro: 'Imagem não encontrada.' });

  db[idx].tamanho      = tamanhoOtimizado || req.file.size;
  db[idx].atualizado_at = new Date().toISOString();
  saveDB(db);

  res.json({ url: db[idx].url, nome: db[idx].nome, id: db[idx].id, tamanho: db[idx].tamanho });
});

// DELETE /api/imagens/:id
app.delete('/api/imagens/:id', (req, res) => {
  const db  = loadDB();
  const idx = db.findIndex(i => i.id === req.params.id);
  if (idx === -1) return res.status(404).json({ erro: 'Imagem não encontrada.' });

  const item = db[idx];
  const filePath = path.join(UPLOADS_DIR, item.cliente, path.basename(item.url));
  try { if (fs.existsSync(filePath)) fs.unlinkSync(filePath); } catch {}

  db.splice(idx, 1);
  saveDB(db);
  res.json({ ok: true });
});

// ════════════════════════════════════════════════════════════════
// BANCO DE CENAS — biblioteca de imagens de referência (não é por
// cliente: são cenas reaproveitáveis entre clientes, cada uma com uma
// descrição do que fazer e tags pra busca) usada no seletor de "Cena"
// da Fábrica de Copy (forja-copy-roteiros.html). Fica separado do banco
// de imagens acima (coleção, pasta de upload e JSON próprios), mas
// reaproveita a mesma infra de upload/estático já rodando neste server.
// ════════════════════════════════════════════════════════════════
const CENAS_DIR    = path.join(UPLOADS_DIR, 'cenas');
if (!fs.existsSync(CENAS_DIR)) fs.mkdirSync(CENAS_DIR, { recursive: true });
const CENAS_DB_FILE = process.env.CENAS_DB_FILE || path.join(CENAS_DIR, '_db.json');

function loadCenasDB() {
  try { return JSON.parse(fs.readFileSync(CENAS_DB_FILE, 'utf8')); }
  catch { return []; }
}
function saveCenasDB(data) {
  fs.writeFileSync(CENAS_DB_FILE, JSON.stringify(data, null, 2));
}

const cenaStorage = multer.diskStorage({
  destination(req, file, cb) { cb(null, CENAS_DIR); },
  filename(req, file, cb) {
    const ext  = path.extname(file.originalname);
    const base = path.basename(file.originalname, ext)
      .replace(/[^a-zA-Z0-9_\-]/g, '_').toLowerCase();
    cb(null, `${base}_${Date.now()}${ext}`);
  }
});
const uploadCena = multer({
  storage: cenaStorage,
  limits: { fileSize: 20 * 1024 * 1024 },
  fileFilter(req, file, cb) {
    if (!file.mimetype.startsWith('image/')) return cb(new Error('Apenas imagens são permitidas.'));
    cb(null, true);
  }
});

// normaliza a lista de tags vinda do form (string "piso, fachada" ou array) —
// minúsculo e sem espaço sobrando, pra busca ficar consistente
function parseTags(raw) {
  if (Array.isArray(raw)) raw = raw.join(',');
  return String(raw || '').split(',').map(t => t.trim().toLowerCase()).filter(Boolean);
}

// GET /api/cenas?tag=piso&q=corredor — tag filtra por 1 tag exata, q busca por texto
// livre na descrição e nas tags (usado pelo seletor de cenas dos roteiros)
app.get('/api/cenas', (req, res) => {
  let db = loadCenasDB();
  const { tag, q } = req.query;
  if (tag) db = db.filter(c => (c.tags || []).includes(String(tag).toLowerCase()));
  if (q) {
    const needle = String(q).toLowerCase();
    db = db.filter(c =>
      (c.descricao || '').toLowerCase().includes(needle) ||
      (c.tags || []).some(t => t.includes(needle))
    );
  }
  res.json(db.sort((a, b) => (b.criado_at || '').localeCompare(a.criado_at || '')));
});

// GET /api/cenas/tags — lista de tags já usadas, pra popular os filtros/sugestões
app.get('/api/cenas/tags', (req, res) => {
  const db = loadCenasDB();
  const set = new Set();
  db.forEach(c => (c.tags || []).forEach(t => set.add(t)));
  res.json(Array.from(set).sort());
});

// POST /api/cenas/upload — multipart: file + descricao + tags ("piso, fachada")
app.post('/api/cenas/upload', uploadCena.single('file'), async (req, res) => {
  if (!req.file) return res.status(400).json({ erro: 'Nenhum arquivo enviado.' });
  const descricao = (req.body.descricao || '').trim();
  if (!descricao) {
    try { fs.unlinkSync(req.file.path); } catch {}
    return res.status(400).json({ erro: 'Descrição da cena é obrigatória.' });
  }

  const tamanhoOtimizado = await otimizarImagem(req.file.path, req.file.mimetype);

  const BASE_URL = process.env.BASE_URL || `http://localhost:${PORT}`;
  const registro = {
    id:        uuidv4(),
    nome:      req.file.originalname,
    descricao: descricao,
    tags:      parseTags(req.body.tags),
    url:       `${BASE_URL}/uploads/cenas/${req.file.filename}`,
    tamanho:   tamanhoOtimizado || req.file.size,
    criado_at: new Date().toISOString(),
  };

  const db = loadCenasDB();
  db.push(registro);
  saveCenasDB(db);
  res.json(registro);
});

// Multer específico pra SUBSTITUIR o arquivo de uma cena já cadastrada,
// mesmo padrão do /api/imagens/:id/substituir: reaproveita o nome de
// arquivo já salvo (mesmo id), a URL nunca muda. Existe pra permitir
// reprocessar (redimensionar/comprimir) cenas antigas sem quebrar o link
// que já pode estar salvo num roteiro publicado.
const storageSubstituirCena = multer.diskStorage({
  destination(req, file, cb) {
    const db   = loadCenasDB();
    const item = db.find(c => c.id === req.params.id);
    if (!item) return cb(new Error('Cena não encontrada.'));
    req._cenaOriginal = item;
    cb(null, CENAS_DIR);
  },
  filename(req, file, cb) {
    cb(null, path.basename(req._cenaOriginal.url));
  }
});
const uploadSubstituirCena = multer({
  storage: storageSubstituirCena,
  limits: { fileSize: 20 * 1024 * 1024 },
  fileFilter(req, file, cb) {
    if (!file.mimetype.startsWith('image/')) return cb(new Error('Apenas imagens são permitidas.'));
    cb(null, true);
  }
});

// PUT /api/cenas/:id/substituir — sobrescreve o arquivo físico da cena
// (mesmo nome/url), passando pela mesma otimização do upload novo.
app.put('/api/cenas/:id/substituir', (req, res, next) => {
  const db = loadCenasDB();
  if (!db.some(c => c.id === req.params.id)) {
    return res.status(404).json({ erro: 'Cena não encontrada.' });
  }
  next();
}, uploadSubstituirCena.single('file'), async (req, res) => {
  if (!req.file) return res.status(400).json({ erro: 'Nenhum arquivo enviado.' });

  const tamanhoOtimizado = await otimizarImagem(req.file.path, req.file.mimetype);

  const db  = loadCenasDB();
  const idx = db.findIndex(c => c.id === req.params.id);
  if (idx === -1) return res.status(404).json({ erro: 'Cena não encontrada.' });

  db[idx].tamanho       = tamanhoOtimizado || req.file.size;
  db[idx].atualizado_at = new Date().toISOString();
  saveCenasDB(db);

  res.json({ url: db[idx].url, nome: db[idx].nome, id: db[idx].id, tamanho: db[idx].tamanho });
});

// PUT /api/cenas/:id — edita descrição/tags de uma cena já cadastrada
app.put('/api/cenas/:id', (req, res) => {
  const db  = loadCenasDB();
  const item = db.find(c => c.id === req.params.id);
  if (!item) return res.status(404).json({ erro: 'Cena não encontrada.' });
  if (req.body.descricao !== undefined) item.descricao = String(req.body.descricao).trim();
  if (req.body.tags !== undefined) item.tags = parseTags(req.body.tags);
  saveCenasDB(db);
  res.json(item);
});

// DELETE /api/cenas/:id
app.delete('/api/cenas/:id', (req, res) => {
  const db  = loadCenasDB();
  const idx = db.findIndex(c => c.id === req.params.id);
  if (idx === -1) return res.status(404).json({ erro: 'Cena não encontrada.' });

  const item = db[idx];
  const filePath = path.join(CENAS_DIR, path.basename(item.url));
  try { if (fs.existsSync(filePath)) fs.unlinkSync(filePath); } catch {}

  db.splice(idx, 1);
  saveCenasDB(db);
  res.json({ ok: true });
});

// ── START ─────────────────────────────────────────────────────
app.listen(PORT, () => {
  console.log(`[banco-imagens] Servidor rodando na porta ${PORT}`);
  console.log(`[banco-imagens] Uploads em: ${UPLOADS_DIR}`);
});
