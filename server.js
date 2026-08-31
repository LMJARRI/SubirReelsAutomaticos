import 'dotenv/config';
import express from 'express';
import session from 'express-session';
import multer from 'multer';
import path from 'path';
import fs from 'fs';
import { fileURLToPath } from 'url';
import { IgApiClient, IgLoginTwoFactorRequiredError } from 'instagram-private-api';
import { analyzeVideoAndGenerateCopy } from './gemini.js';
import { publishReelDirect } from './instagram.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const app = express();
const uploadDir = path.join(__dirname, 'uploads');
if (!fs.existsSync(uploadDir)) fs.mkdirSync(uploadDir);

export const igClients = new Map();
const pendingLogins = new Map();

app.use(express.json());
app.use(
  session({
    secret: 'reels-secret-key-123',
    resave: false,
    saveUninitialized: true,
  })
);
app.use(express.static('public'));
app.use('/uploads', express.static(uploadDir));

const storage = multer.diskStorage({
  destination: (req, file, cb) => cb(null, uploadDir),
  filename: (req, file, cb) => cb(null, `${Date.now()}-${file.originalname}`),
});
const upload = multer({ storage });

// 1. Iniciar sesión con Usuario, Contraseña y 2FA opcional directo
app.post('/api/login-full', async (req, res) => {
  const { username, password, code2fa } = req.body;

  if (!username || !password) {
    return res.status(400).json({ error: 'Usuario y contraseña requeridos.' });
  }

  const ig = new IgApiClient();
  ig.state.generateDevice(username);

  try {
    console.log(`Iniciando sesión completa para @${username}...`);
    await ig.simulate.preLoginFlow();

    let loggedInUser;
    if (code2fa && code2fa.trim()) {
      try {
        loggedInUser = await ig.account.login(username, password);
      } catch (err) {
        if (err.response?.body?.two_factor_info) {
          const twoFactorIdentifier = err.response.body.two_factor_info.two_factor_identifier;
          loggedInUser = await ig.account.twoFactorLogin({
            username,
            verificationCode: code2fa.trim(),
            twoFactorIdentifier,
            verificationMethod: '1',
          });
        } else {
          throw err;
        }
      }
    } else {
      loggedInUser = await ig.account.login(username, password);
    }

    process.nextTick(async () => await ig.simulate.postLoginFlow());

    req.session.userPk = loggedInUser.pk;
    req.session.username = loggedInUser.username;
    igClients.set(loggedInUser.pk, ig);

    console.log(`Sesión iniciada con éxito para @${loggedInUser.username}`);
    res.json({ success: true, username: loggedInUser.username });
  } catch (error) {
    if (error instanceof IgLoginTwoFactorRequiredError) {
      const twoFactorInfo = error.response.body.two_factor_info;
      pendingLogins.set(username, {
        ig,
        twoFactorIdentifier: twoFactorInfo.two_factor_identifier,
      });

      return res.status(401).json({
        requires2FA: true,
        message: 'Código de verificación 2FA requerido.',
      });
    }

    console.error('Error de login:', error.message);
    res.status(401).json({ error: error.message || 'Error de autenticación.' });
  }
});

// 2. Resolver 2FA en paso secundario si fue solicitado
app.post('/api/login-2fa', async (req, res) => {
  const { username, code } = req.body;
  const pending = pendingLogins.get(username);

  if (!pending) {
    return res.status(400).json({ error: 'Sesión expirada. Intenta iniciar sesión nuevamente.' });
  }

  const { ig, twoFactorIdentifier } = pending;
  const cleanCode = code.trim();

  try {
    let loggedInUser;
    try {
      loggedInUser = await ig.account.twoFactorLogin({
        username,
        verificationCode: cleanCode,
        twoFactorIdentifier,
        verificationMethod: '1',
      });
    } catch (e) {
      loggedInUser = await ig.account.twoFactorLogin({
        username,
        verificationCode: cleanCode,
        twoFactorIdentifier,
        verificationMethod: '0',
      });
    }

    req.session.userPk = loggedInUser.pk;
    req.session.username = loggedInUser.username;
    igClients.set(loggedInUser.pk, ig);
    pendingLogins.delete(username);

    res.json({ success: true, username: loggedInUser.username });
  } catch (error) {
    console.error('Error validando 2FA:', error.message);
    res.status(401).json({ error: 'Código 2FA no válido.' });
  }
});

// 3. Iniciar sesión por Cookie Session ID
app.post('/api/login-cookie', async (req, res) => {
  const { sessionid } = req.body;
  if (!sessionid) return res.status(400).json({ error: 'La cookie sessionid es requerida.' });

  const cleanSessionId = decodeURIComponent(sessionid.trim());
  const extractedPk = cleanSessionId.split(':')[0] || cleanSessionId.split('%3A')[0];

  const ig = new IgApiClient();
  ig.state.generateDevice(`user_${extractedPk}`);

  try {
    await ig.state.deserializeCookieJar(JSON.stringify({
      cookies: [
        { key: 'sessionid', value: cleanSessionId, domain: '.instagram.com', path: '/', secure: true, httpOnly: true },
        { key: 'ds_user_id', value: extractedPk, domain: '.instagram.com', path: '/', secure: true, httpOnly: false },
        { key: 'csrftoken', value: 'missing', domain: '.instagram.com', path: '/', secure: true, httpOnly: false },
      ],
    }));

    const userInfo = await ig.user.info(extractedPk);
    req.session.userPk = extractedPk;
    req.session.username = userInfo.username;
    igClients.set(extractedPk, ig);

    res.json({ success: true, username: userInfo.username });
  } catch (error) {
    res.status(401).json({ error: 'Session ID inválido o expirado.' });
  }
});

// 4. Estado de la sesión actual
app.get('/api/me', (req, res) => {
  if (req.session.userPk && igClients.has(req.session.userPk)) {
    res.json({ loggedIn: true, username: req.session.username });
  } else {
    res.json({ loggedIn: false });
  }
});

// 5. Cerrar sesión
app.post('/api/logout', (req, res) => {
  if (req.session.userPk) {
    igClients.delete(req.session.userPk);
    req.session.destroy();
  }
  res.json({ success: true });
});

// 6. Analizar videos en lote con Gemini
app.post('/api/analyze-videos', upload.array('videos', 20), async (req, res) => {
  if (!req.session.userPk || !igClients.has(req.session.userPk)) {
    return res.status(401).json({ error: 'Debes iniciar sesión con Instagram primero.' });
  }

  const results = [];
  for (const file of req.files) {
    try {
      const caption = await analyzeVideoAndGenerateCopy(file.path);
      results.push({
        filename: file.filename,
        originalName: file.originalname,
        localFilePath: file.path,
        videoUrl: `/uploads/${file.filename}`,
        caption: caption,
      });
    } catch (err) {
      results.push({
        filename: file.filename,
        originalName: file.originalname,
        localFilePath: file.path,
        videoUrl: `/uploads/${file.filename}`,
        caption: 'Error generando texto con Gemini: ' + err.message,
      });
    }
  }

  res.json({ success: true, videos: results });
});

// 7. Publicar o programar lote con Trial Reels y texto editado
app.post('/api/publish-reels', async (req, res) => {
  if (!req.session.userPk || !igClients.has(req.session.userPk)) {
    return res.status(401).json({ error: 'No autorizado' });
  }

  const { items, isTrial, gradMode, scheduledTime } = req.body;
  const igClient = igClients.get(req.session.userPk);

  let delay = 0;
  if (scheduledTime) {
    const scheduledDate = new Date(scheduledTime).getTime();
    const now = Date.now();
    if (scheduledDate > now) delay = scheduledDate - now;
  }

  const runPublish = async () => {
    console.log(`\nIniciando subida de ${items.length} Reels...`);
    for (const item of items) {
      try {
        console.log(`Subiendo ${item.originalName}...`);
        const resIg = await publishReelDirect(igClient, item.localFilePath, item.caption, isTrial, gradMode);
        console.log(`[Éxito] ${item.originalName} publicado. Media ID:`, resIg.media?.id);
      } catch (e) {
        console.error(`[Error] Falló ${item.originalName}:`, e.message);
      }
      await new Promise((r) => setTimeout(r, 4000));
    }
  };

  if (delay > 0) {
    console.log(`Lote programado para ejecutarse en ${(delay / 1000).toFixed(0)} segundos.`);
    setTimeout(runPublish, delay);
    res.json({ success: true, message: `Programado para ${new Date(scheduledTime).toLocaleString()}` });
  } else {
    setImmediate(runPublish);
    res.json({ success: true, message: 'Subida iniciada en segundo plano.' });
  }
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log(`Servidor activo en http://localhost:${PORT}`));