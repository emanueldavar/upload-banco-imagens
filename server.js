'use strict';

const express    = require('express');
const multer     = require('multer');
const cors       = require('cors');
const path       = require('path');
const fs         = require('fs');
const { v4: uuidv4 } = require('uuid');

const app  = express();
const PORT = process.env.PORT || 3001;

// Pasta onde os uploads ficam salvos (volume persistente)
const UPLOADS_DIR = process.env.UPLOADS_DIR || path.join(__dirname, 'uploads');

// Garante que a pasta existe
if (!fs.existsSync(UPLOADS_DIR)) fs.mkdirSync(UPLOADS_DIR, { recursive: true });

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
app.use('/uploads', express.static(UPLOADS_DIR));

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
app.post('/api/imagens/upload', upload.single('file'), (req, res) => {
  if (!req.file) return res.status(400).json({ erro: 'Nenhum arquivo enviado.' });

  const BASE_URL = process.env.BASE_URL || `http://localhost:${PORT}`;
  const cliente  = (req.query.cliente || req.body.cliente || 'sem-cliente').replace(/[^a-zA-Z0-9_\-]/g, '_').toLowerCase();
  const url      = `${BASE_URL}/uploads/${cliente}/${req.file.filename}`;

  const registro = {
    id:        uuidv4(),
    nome:      req.file.originalname,
    cliente:   cliente,
    url:       url,
    tamanho:   req.file.size,
    criado_at: new Date().toISOString()
  };

  const db = loadDB();
  db.push(registro);
  saveDB(db);

  res.json({ url: registro.url, nome: registro.nome, id: registro.id });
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

// ── START ─────────────────────────────────────────────────────
app.listen(PORT, () => {
  console.log(`[banco-imagens] Servidor rodando na porta ${PORT}`);
  console.log(`[banco-imagens] Uploads em: ${UPLOADS_DIR}`);
});
