// ============================================
// CONFIGURACIÓN SUPABASE — leer desde config.js (no versionado)
// Ver config.example.js para el formato.
// ============================================
const CONFIG = (typeof window !== 'undefined' && window.BM_CONFIG) || {};

const SUPABASE_URL = CONFIG.SUPABASE_URL || '';
const SUPABASE_KEY = CONFIG.SUPABASE_KEY || '';
const STORAGE_BUCKET = 'movimientos_fotos';

if (!SUPABASE_URL || !SUPABASE_KEY) {
  console.warn('BetterMancera Admin: faltan variables de configuración. Revisa config.js.');
}

let supabaseClient = null;
let movimientosData = [];
let asociadosData = [];
let perfilesAdminData = {};
let modoFormulario = 'pedido';
let modalSaveHandler = null;
let filtroSaldo = 'todos';
let filtroAltasSaldo = 'todos';
let filtroSemanalSaldo = 'todos';
let filtroOrigen = 'todos';
let switchViewFn = null;
const previewUrls = new Map();
// Datos tal como llegaron del servidor (o de la copia local si no hay internet).
// movimientosData/asociadosData = esto + los registros pendientes de enviar.
let movimientosServidor = [];
let asociadosServidor = [];

function getSupabase() {
  if (supabaseClient) return supabaseClient;

  if (!window.supabase?.createClient) {
    throw new Error('Supabase no se cargó. Revisa tu conexión o recarga la página.');
  }

  // Se usa storageKey: 'bm-admin-auth' con persistSession: true y autoRefreshToken: true.
  // El storageKey propio es indispensable para que el panel administrativo no herede
  // ni interfiera con la sesión de un cliente logueado en la tienda online (usuarios/tienda.js)
  // guardada bajo la clave default en el localStorage del mismo origen.
  supabaseClient = window.supabase.createClient(SUPABASE_URL, SUPABASE_KEY, {
    auth: {
      persistSession: true,
      autoRefreshToken: true,
      storageKey: 'bm-admin-auth',
    },
    // La app ya gestiona reintentos desde la bandeja de salida y la píldora;
    // evitar el backoff interno de supabase-js cuando el servidor no responde.
    db: {
      retry: false,
    },
  });
  return supabaseClient;
}

// ============================================
// Autenticación de Administrador (Paso 5)
// ============================================
let isAdminAuthenticated = false;
let isAuthenticating = false;

function actualizarAvisoPendientesLogin() {
  const aviso = document.getElementById('login-pendientes-aviso');
  const texto = document.getElementById('login-pendientes-texto');
  if (!aviso || !texto) return;
  const mostrar = pendientesCount > 0;
  aviso.classList.toggle('hidden', !mostrar);
  aviso.classList.toggle('flex', mostrar);
  if (mostrar) {
    texto.textContent = `Tienes ${pendientesCount} registro(s) sin enviar guardados en este teléfono. No se perderán al iniciar sesión.`;
  }
}

function showLoginScreen(errorMessage = '', showRetry = false) {
  isAdminAuthenticated = false;
  isAuthenticating = false;
  limpiarIneCacheMemoria();
  const pantallaLogin = document.getElementById('pantalla-login');
  if (pantallaLogin) pantallaLogin.classList.remove('hidden');

  actualizarAvisoPendientesLogin();
  setLoginError(errorMessage, showRetry);

  const passInput = document.getElementById('login-password');
  if (passInput) passInput.value = '';
}

function hideLoginScreen() {
  const pantallaLogin = document.getElementById('pantalla-login');
  if (pantallaLogin) pantallaLogin.classList.add('hidden');

  setLoginError('', false);
}

function setLoginError(message, showRetry = false) {
  const errorEl = document.getElementById('login-error');
  const errorTextEl = document.getElementById('login-error-texto');
  const btnRetry = document.getElementById('btn-login-reintentar');
  if (!errorEl || !errorTextEl) return;

  if (message) {
    errorTextEl.textContent = message;
    errorEl.classList.remove('hidden');
    if (btnRetry) {
      if (showRetry) {
        btnRetry.classList.remove('hidden');
      } else {
        btnRetry.classList.add('hidden');
      }
    }
  } else {
    errorEl.classList.add('hidden');
    errorTextEl.textContent = '';
    if (btnRetry) btnRetry.classList.add('hidden');
  }
}

// Devuelve { ok: true, esAdmin: boolean } o { ok: false, error: Error }
// Permite distinguir fallos de red de una respuesta legítima es_admin = false.
async function verifyEsAdmin() {
  try {
    const { data, error } = await getSupabase().rpc('es_admin');
    if (error) {
      return { ok: false, error };
    }
    const esAdmin = Boolean(data);
    if (esAdmin) rememberAdminVerificado();
    return { ok: true, esAdmin };
  } catch (err) {
    return { ok: false, error: err };
  }
}

async function handleLoginSubmit(event) {
  event.preventDefault();

  const emailInput = document.getElementById('login-email');
  const passwordInput = document.getElementById('login-password');
  const btnSubmit = document.getElementById('btn-login-submit');

  const email = emailInput?.value.trim() || '';
  const password = passwordInput?.value || '';

  if (!email || !password) {
    setLoginError('Ingresa tu correo y contraseña.');
    return;
  }

  setLoginError('');
  if (btnSubmit) setButtonLoading(btnSubmit, true, 'Verificando...');
  isAuthenticating = true;

  try {
    const { data, error } = await getSupabase().auth.signInWithPassword({
      email,
      password,
    });

    if (error) {
      isAuthenticating = false;
      const msg = error.message || '';
      if (/invalid login credentials|invalid credentials/i.test(msg)) {
        setLoginError('Correo o contraseña incorrectos.');
      } else if (isNetworkError(error)) {
        marcarEstadoServidor(false);
        setLoginError(
          navigator.onLine
            ? 'Tu teléfono tiene internet, pero el servidor no responde. Intenta de nuevo más tarde.'
            : 'Sin conexión a internet. Revisa tu señal e intenta de nuevo.',
          true
        );
      } else {
        setLoginError(formatFriendlyError(error, 'Error al iniciar sesión.'));
      }
      return;
    }

    if (!data?.user) {
      isAuthenticating = false;
      setLoginError('No se pudo verificar el usuario.');
      return;
    }

    // Verificar si el usuario autenticado tiene rol admin registrado
    const resAdmin = await verifyEsAdmin();
    if (!resAdmin.ok) {
      // Error de red o timeout en el RPC: NO cerrar sesión, permitir reintento
      isAuthenticating = false;
      if (isNetworkError(resAdmin.error)) marcarEstadoServidor(false);
      setLoginError(
        navigator.onLine
          ? 'No se pudo verificar tu acceso porque el servidor no responde. Intenta de nuevo más tarde.'
          : 'No se pudo verificar tu acceso. Revisa tu conexión a internet e intenta de nuevo.',
        true
      );
      return;
    }

    if (!resAdmin.esAdmin) {
      // Usuario autenticado pero no autorizado como admin
      isAuthenticating = false;
      await getSupabase().auth.signOut();
      setLoginError('Esta cuenta no tiene acceso al panel.');
      return;
    }

    // Acceso verificado: entrar y cargar datos
    await onAdminAuthenticated();
  } catch (err) {
    isAuthenticating = false;
    console.error('handleLoginSubmit error:', err);
    setLoginError(formatFriendlyError(err, 'Error inesperado al entrar.'));
  } finally {
    if (btnSubmit) setButtonLoading(btnSubmit, false);
  }
}

async function handleLogout() {
  let pendientes = 0;
  let errorContando = false;
  try {
    pendientes = await contarPendientesEstricto();
  } catch (err) {
    errorContando = true;
    console.warn('No se pudo verificar la bandeja de salida antes de salir:', err);
  }

  let confirmarBorrarPendientes = false;
  if (errorContando) {
    const ok = confirm(
      'No se pudo comprobar si hay registros pendientes por enviar en este teléfono.\n\n' +
        'Se cerrará sesión sin borrar la bandeja de salida. ¿Continuar?'
    );
    if (!ok) return;
  } else if (pendientes > 0) {
    const ok = confirm(
      `Tienes ${pendientes} registro(s) guardados en este teléfono que todavía NO se envían.\n\n` +
        'Si cierras sesión y confirmas, se perderán. ¿Cerrar sesión y borrar los pendientes?'
    );
    if (!ok) return;
    confirmarBorrarPendientes = true;
  }

  try {
    await getSupabase().auth.signOut({
      scope: getEstadoConexion() === 'online' ? 'global' : 'local',
    });
  } catch (err) {
    console.warn('signOut error:', err);
  } finally {
    await borrarDatosLocales({
      limpiarPendientes: confirmarBorrarPendientes,
      esperadosPendientes: confirmarBorrarPendientes ? pendientes : null,
    });
    showLoginScreen();
  }
}

async function onAdminAuthenticated() {
  if (isAdminAuthenticated) return;
  isAdminAuthenticated = true;
  isAuthenticating = false;
  hideLoginScreen();

  try {
    await Promise.all([fetchMovimientos(), fetchAsociados()]);
  } catch (err) {
    console.error('Error al cargar datos de panel tras login:', err);
  }
  sincronizarPendientes();
}

async function checkInitialAdminSession() {
  await contarPendientes();
  updateEstadoConexion();
  try {
    const { data, error } = await getSupabase().auth.getSession();
    if (error || !data?.session?.user) {
      // Sin internet o servidor inaccesible el token vencido no se puede renovar:
      // si este teléfono ya fue verificado como admin, se entra con la copia local.
      const fallaRed = !navigator.onLine || isNetworkError(error);
      if (fallaRed && navigator.onLine) marcarEstadoServidor(false);
      if (fallaRed && puedeEntrarSinConexion()) {
        await onAdminAuthenticated();
        return;
      }
      if (fallaRed) {
        showLoginScreen(
          navigator.onLine
            ? 'Tu teléfono tiene internet, pero el servidor no responde. Intenta de nuevo más tarde.'
            : 'Sin conexión a internet. Revisa tu señal e intenta de nuevo.',
          true
        );
        return;
      }
      showLoginScreen();
      return;
    }

    // Verificar si la sesión existente pertenece a un administrador
    const resAdmin = await verifyEsAdmin();
    if (!resAdmin.ok) {
      // Falla de red: NO hacer signOut para no expulsar al usuario ni perder la bandeja
      console.warn('Fallo de red al verificar sesión admin existente:', resAdmin.error);
      const fallaRed = isNetworkError(resAdmin.error);
      if (fallaRed && navigator.onLine) marcarEstadoServidor(false);
      if (fallaRed && puedeEntrarSinConexion()) {
        await onAdminAuthenticated();
        return;
      }
      showLoginScreen(
        navigator.onLine
          ? 'Tu teléfono tiene internet, pero el servidor no responde. Intenta de nuevo más tarde.'
          : 'No se pudo verificar tu acceso. Revisa tu conexión a internet.',
        true
      );
      return;
    }

    marcarEstadoServidor(true);
    if (!resAdmin.esAdmin) {
      await getSupabase().auth.signOut();
      showLoginScreen('Esta cuenta no tiene acceso al panel.');
      return;
    }

    await onAdminAuthenticated();
  } catch (err) {
    console.error('checkInitialAdminSession error:', err);
    if (isNetworkError(err) && navigator.onLine) marcarEstadoServidor(false);
    showLoginScreen(
      navigator.onLine
        ? 'No se pudo verificar tu acceso porque el servidor no responde.'
        : 'No se pudo verificar tu acceso. Revisa tu conexión.',
      true
    );
  }
}

function setupAuthListeners() {
  document.getElementById('form-login')?.addEventListener('submit', handleLoginSubmit);
  document.getElementById('btn-logout-drawer')?.addEventListener('click', handleLogout);
  document.getElementById('btn-logout-header')?.addEventListener('click', handleLogout);

  document.getElementById('btn-login-reintentar')?.addEventListener('click', async () => {
    const btnRetry = document.getElementById('btn-login-reintentar');
    if (btnRetry) setButtonLoading(btnRetry, true, 'Reintentando...');
    try {
      await checkInitialAdminSession();
    } finally {
      if (btnRetry) setButtonLoading(btnRetry, false);
    }
  });

  try {
    getSupabase().auth.onAuthStateChange(async (event, session) => {
      if (event === 'SIGNED_OUT' || !session) {
        if (isAdminAuthenticated) {
          showLoginScreen();
        }
      } else if (event === 'SIGNED_IN' || event === 'TOKEN_REFRESHED') {
        // Evitar procesar doble si handleLoginSubmit ya está en curso o si ya está autenticado
        if (!isAdminAuthenticated && !isAuthenticating && session?.user) {
          isAuthenticating = true;
          const resAdmin = await verifyEsAdmin();
          if (!resAdmin.ok) {
            isAuthenticating = false;
            const fallaRed = isNetworkError(resAdmin.error);
            if (fallaRed && navigator.onLine) marcarEstadoServidor(false);
            if (fallaRed && puedeEntrarSinConexion()) {
              await onAdminAuthenticated();
            } else {
              showLoginScreen(
                navigator.onLine
                  ? 'No se pudo verificar tu acceso porque el servidor no responde.'
                  : 'No se pudo verificar tu acceso. Revisa tu conexión.',
                true
              );
            }
          } else if (resAdmin.esAdmin) {
            marcarEstadoServidor(true);
            await onAdminAuthenticated();
          } else {
            isAuthenticating = false;
            await getSupabase().auth.signOut();
            showLoginScreen('Esta cuenta no tiene acceso al panel.');
          }
        }
      }
    });
  } catch (err) {
    console.warn('onAuthStateChange listener error:', err);
  }
}

async function fetchPerfilesAdmin() {
  let perfiles;
  try {
    const { data, error } = await getSupabase().from('perfiles').select('id, nombre, apellidos, telefono, ciudad');
    if (error) throw error;
    perfiles = data || [];
    window.BMStore?.cacheSet('perfiles', perfiles);
  } catch (err) {
    console.warn('Error al cargar perfiles para admin:', err);
    const cached = await window.BMStore?.cacheGet('perfiles');
    perfiles = cached?.value || [];
  }
  perfilesAdminData = {};
  perfiles.forEach(function (p) {
    if (p.id) perfilesAdminData[p.id] = p;
  });
}

// ============================================
// Modo sin internet
// - Lectura: se guarda una copia de los datos en el teléfono (BMStore).
// - Escritura: pedidos, pagos y altas creados sin señal van a una bandeja
//   de salida (con sus fotos) y se envían solos cuando vuelve el internet.
// - Editar / borrar / renombrar requieren internet (evita conflictos).
// ============================================
const ADMIN_VERIFICADO_KEY = 'bm-admin-verificado';
const SUPABASE_AUTH_KEY = 'bm-admin-auth';
// Debe coincidir con FOTOS_CACHE en sw.js
const FOTOS_CACHE_NAME = 'bettermancera-fotos-v1';
const MAX_FOTOS_CACHE = 400;
const INE_BUCKET = 'ine_fotos';
const INE_PATH_RE = /\/storage\/v1\/object\/(?:(?:public|authenticated|sign)\/)?ine_fotos\/([^?#]+)/;
let mostrandoCopiaLocal = false;
let copiaLocalGuardadaEn = null;
let servidorInaccesible = false;
let pendientesCount = 0;
let pendientesConError = 0;
let sincronizando = false;
let outboxPhotoUrls = new Map();
// Fotos de INE descargadas con sesión de admin (solo en memoria, nunca en caché persistente).
const ineObjectUrls = new Map();
const ineInFlight = new Map();
let visorCargaToken = 0;

function esUrlIne(url) {
  return typeof url === 'string' && INE_PATH_RE.test(url);
}

function extraerRutaIne(url) {
  if (typeof url !== 'string') return null;
  const match = url.match(INE_PATH_RE);
  if (!match) return null;
  try {
    return decodeURIComponent(match[1]);
  } catch {
    return match[1];
  }
}

function revocarIneObjectUrl(url) {
  const entry = ineObjectUrls.get(url);
  if (!entry) return;
  try { URL.revokeObjectURL(entry.objectUrl); } catch {}
  ineObjectUrls.delete(url);
}

function limpiarIneCacheMemoria() {
  for (const url of Array.from(ineObjectUrls.keys())) {
    revocarIneObjectUrl(url);
  }
  ineInFlight.clear();
}

function podarIneCacheMemoria() {
  const activas = new Set();
  asociadosData.forEach((a) => {
    if (a?.url_ine && esUrlIne(a.url_ine)) activas.add(a.url_ine);
  });
  if (visorFotoEstado?.url && esUrlIne(visorFotoEstado.url)) {
    activas.add(visorFotoEstado.url);
  }
  for (const url of Array.from(ineObjectUrls.keys())) {
    if (!activas.has(url)) revocarIneObjectUrl(url);
  }
}

function guardarIneEnMemoria(url, blob) {
  if (!url || !(blob instanceof Blob) || !esUrlIne(url)) return null;
  revocarIneObjectUrl(url);
  const entry = { objectUrl: URL.createObjectURL(blob), blob };
  ineObjectUrls.set(url, entry);
  return entry;
}

async function obtenerIneObjectUrl(rawUrl, { forzar = false } = {}) {
  if (!rawUrl) throw new Error('URL de INE vacía');
  if (String(rawUrl).startsWith('blob:')) {
    return { objectUrl: rawUrl, blob: null, local: true };
  }
  const ruta = extraerRutaIne(rawUrl);
  if (!ruta) throw new Error('Ruta de INE inválida');

  if (!forzar && ineObjectUrls.has(rawUrl)) {
    return ineObjectUrls.get(rawUrl);
  }
  if (!forzar && ineInFlight.has(rawUrl)) {
    return ineInFlight.get(rawUrl);
  }
  if (!navigator.onLine) {
    const err = new Error('Sin conexión a internet');
    err.name = 'NetworkError';
    throw err;
  }

  const promesa = (async () => {
    const { data: sessionData, error: sessionError } = await getSupabase().auth.getSession();
    if (sessionError) {
      if (isNetworkError(sessionError) && navigator.onLine) marcarEstadoServidor(false);
      throw sessionError;
    }
    if (!sessionData?.session) {
      const err = new Error('Sesión vencida');
      err.status = 401;
      throw err;
    }

    const { data: blob, error } = await getSupabase().storage.from(INE_BUCKET).download(ruta);
    if (error) {
      if (isNetworkError(error) && navigator.onLine) marcarEstadoServidor(false);
      throw error;
    }
    if (!(blob instanceof Blob) || blob.size === 0) {
      throw new Error('Archivo de INE vacío');
    }
    return guardarIneEnMemoria(rawUrl, blob);
  })();

  ineInFlight.set(rawUrl, promesa);
  try {
    return await promesa;
  } finally {
    ineInFlight.delete(rawUrl);
  }
}

function getEstadoConexion() {
  if (!navigator.onLine) return 'sin_internet';
  if (servidorInaccesible) return 'sin_servidor';
  return 'online';
}

function marcarEstadoServidor(disponible) {
  const estadoPrevio = getEstadoConexion();
  servidorInaccesible = !disponible;
  const estadoNuevo = getEstadoConexion();
  updateEstadoConexion();
  if (disponible && estadoPrevio !== 'online' && estadoNuevo === 'online') {
    reintentarFotosFallidas();
  }
}

function isNetworkError(err) {
  if (!err) return !navigator.onLine;
  if (err.fotoIlegible) return false;
  const name = String(err.name || '');
  if (/^(NotReadableError|InvalidStateError|EncodingError|QuotaExceededError|DataCloneError)$/i.test(name)) {
    return false;
  }
  if (!navigator.onLine) return true;
  const status = Number(err.status || err.statusCode || 0);
  if (name === 'AuthRetryableFetchError') return true;
  if (status === 0 && /fetch|network|load failed|timeout|abort/i.test(`${err.message || ''} ${err}`)) return true;
  if ((status >= 502 && status <= 504) || (status >= 520 && status <= 530)) return true;
  const msg = `${name} ${err.message || ''} ${err.details || ''} ${err}`;
  return /failed to fetch|networkerror|network error|load failed|network request failed|fetch failed|err_internet|err_network|err_name_not_resolved|nxdomain|enotfound|econnrefused|econnreset|etimedout|timed? ?out|aborted|dns/i.test(msg);
}

const ETIQUETAS_ETAPA = {
  sesion: 'sesión',
  consulta: 'consulta',
  foto: 'foto',
  insercion: 'inserción',
  progreso: 'guardado local',
};

function marcarErrorEtapa(err, etapa, extra = {}) {
  const error = err instanceof Error ? err : new Error(err?.message || String(err || 'Error desconocido'));
  if (!error._etapa) error._etapa = etapa;
  if (err && typeof err === 'object') {
    if (error.status == null && err.status != null) error.status = err.status;
    if (error.statusCode == null && err.statusCode != null) error.statusCode = err.statusCode;
    if (error.code == null && err.code != null) error.code = err.code;
    if (error.details == null && err.details != null) error.details = err.details;
  }
  Object.assign(error, extra);
  return error;
}

function sanitizarMensajeTecnico(texto) {
  let s = String(texto || '').replace(/\s+/g, ' ').trim();
  // Quitar URLs completas y tokens para no filtrar datos ni credenciales en capturas.
  s = s.replace(/https?:\/\/\S+/gi, '[url]');
  s = s.replace(/bearer\s+\S+/gi, 'Bearer [oculto]');
  if (s.length > 140) s = `${s.slice(0, 137)}...`;
  return s || 'Error sin detalle';
}

function resumirErrorTecnico(err, etapaFallback = 'insercion') {
  const etapaKey = err?._etapa || etapaFallback;
  const etapa = ETIQUETAS_ETAPA[etapaKey] || etapaKey;
  const name = err?.name && err.name !== 'Error' ? `${err.name}: ` : '';
  const status = Number(err?.status || err?.statusCode || 0);
  const code = err?.code ? ` (${err.code})` : '';
  const statusTxt = status > 0 ? `HTTP ${status}${code} - ` : (err?.code ? `${err.code}: ` : '');
  const baseMsg = err?.message || String(err || 'Error desconocido');
  const detalle = sanitizarMensajeTecnico(`${statusTxt}${name}${baseMsg}`);
  return { etapaKey, etapa, detalle, linea: `[${etapa}] ${detalle}` };
}

// Sonda ligera con límite de tiempo para no declarar el servidor caído por un
// "Load failed" aislado (por ejemplo al subir un Blob de IndexedDB en iOS WebKit).
async function comprobarServidorDisponible(timeoutMs = 5000) {
  if (!navigator.onLine) return false;
  if (!SUPABASE_URL || !SUPABASE_KEY) return false;
  const hasAbort = typeof AbortController === 'function';
  const controller = hasAbort ? new AbortController() : null;
  let timer = null;
  try {
    const headers = { apikey: SUPABASE_KEY };
    try {
      const raw = localStorage.getItem(SUPABASE_AUTH_KEY);
      const parsed = raw ? JSON.parse(raw) : null;
      const token = parsed?.access_token || parsed?.currentSession?.access_token;
      if (token) headers.Authorization = `Bearer ${token}`;
    } catch {}
    const fetchPromise = fetch(`${SUPABASE_URL}/rest/v1/movimientos?select=id&limit=1`, {
      method: 'GET',
      headers,
      cache: 'no-store',
      signal: controller ? controller.signal : undefined,
    });
    const res = await new Promise((resolve, reject) => {
      timer = setTimeout(() => {
        if (controller) {
          try { controller.abort(); } catch {}
        }
        reject(new Error('timeout'));
      }, timeoutMs);
      fetchPromise.then(resolve, reject);
    });
    const status = Number(res.status || 0);
    // Cualquier respuesta HTTP no-gateway indica que el servidor SÍ responde.
    return !(status >= 502 && status <= 504) && !(status >= 520 && status <= 530);
  } catch {
    return false;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function isDefinitiveClientError(err) {
  if (!err || isNetworkError(err)) return false;
  const status = Number(err.status || err.statusCode || 0);
  if (status >= 400 && status < 500) return true;
  // PostgREST suele devolver códigos SQLSTATE/PGRST en error.code sin status HTTP
  const code = String(err.code || '');
  return /^(22|23|42|PGRST)\w+$/i.test(code);
}

function getStoredSessionUserId() {
  try {
    const raw = localStorage.getItem(SUPABASE_AUTH_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    return parsed?.user?.id || parsed?.currentSession?.user?.id || null;
  } catch (err) {
    return null;
  }
}

function rememberAdminVerificado() {
  const uid = getStoredSessionUserId();
  if (!uid) return;
  try {
    localStorage.setItem(ADMIN_VERIFICADO_KEY, uid);
  } catch (err) {
    /* almacenamiento bloqueado: solo se pierde el acceso sin conexión */
  }
}

// Solo se permite entrar sin conexión si ESTE teléfono ya verificó antes
// que la sesión guardada es de un administrador. Sin internet no se puede
// leer ni escribir nada del servidor, así que solo expone la copia local.
function puedeEntrarSinConexion() {
  try {
    const uid = getStoredSessionUserId();
    return Boolean(uid) && localStorage.getItem(ADMIN_VERIFICADO_KEY) === uid;
  } catch (err) {
    return false;
  }
}

async function borrarDatosLocales({ limpiarPendientes = false, esperadosPendientes = null } = {}) {
  try {
    localStorage.removeItem(ADMIN_VERIFICADO_KEY);
  } catch (err) {
    /* noop */
  }
  revokeOutboxPhotoUrls();
  limpiarIneCacheMemoria();
  movimientosServidor = [];
  asociadosServidor = [];
  await window.BMStore?.cacheClear();
  if (limpiarPendientes === true) {
    try {
      const actual = await contarPendientesEstricto();
      if (esperadosPendientes === null || actual === esperadosPendientes) {
        await window.BMStore?.outboxClear();
        pendientesCount = 0;
      } else {
        pendientesCount = actual;
      }
    } catch (err) {
      console.warn('No se pudo limpiar la bandeja de salida de forma segura:', err);
    }
  } else {
    await contarPendientes();
  }
  updateEstadoConexion();
}

async function contarPendientesEstricto() {
  if (!window.BMStore) return 0;
  const count = typeof window.BMStore.outboxCount === 'function'
    ? await window.BMStore.outboxCount()
    : (await window.BMStore.outboxList()).length;
  pendientesCount = count;
  return count;
}

async function contarPendientes() {
  const items = (await window.BMStore?.outboxList()) || [];
  pendientesCount = items.length;
  return pendientesCount;
}

function requiereInternet(accion) {
  const estado = getEstadoConexion();
  if (estado === 'online') return true;
  const encabezado = estado === 'sin_servidor'
    ? `El servidor no responde en este momento; no se puede ${accion}.`
    : `Necesitas internet para ${accion}.`;
  alert(
    `${encabezado}\n\n` +
      'Sí puedes registrar pedidos, pagos y asociados nuevos: se guardan en el teléfono y se envían solos cuando el servidor vuelva a responder.'
  );
  return false;
}

function formatHaceCuanto(timestamp) {
  if (!timestamp) return '';
  const min = Math.round((Date.now() - timestamp) / 60000);
  if (min < 1) return 'hace un momento';
  if (min < 60) return `hace ${min} min`;
  const h = Math.round(min / 60);
  if (h < 24) return `hace ${h} h`;
  return `el ${new Date(timestamp).toLocaleDateString('es-MX', { day: 'numeric', month: 'short' })}`;
}

function updateEstadoConexion() {
  const pill = document.getElementById('estado-conexion');
  const icono = document.getElementById('estado-conexion-icono');
  const texto = document.getElementById('estado-conexion-texto');
  if (!pill || !icono || !texto) return;

  const estado = getEstadoConexion();
  const offline = estado === 'sin_internet';
  const sinServidor = estado === 'sin_servidor';
  const visible = offline || sinServidor || pendientesCount > 0 || mostrandoCopiaLocal || sincronizando;
  pill.classList.toggle('hidden', !visible);
  pill.classList.toggle('flex', visible);
  if (!visible) {
    texto.textContent = '';
    return;
  }

  const porEnviar = pendientesCount > 0 ? `${pendientesCount} por enviar` : '';
  const setPillTexto = (linea1, linea2 = '') => {
    if (linea2) {
      texto.innerHTML = `<span class="block" style="font-size:0.625rem;opacity:0.9;">${escapeHtml(linea1)}</span><span class="block" style="font-size:0.6875rem;">${escapeHtml(linea2)}</span>`;
    } else {
      texto.textContent = linea1;
    }
  };
  icono.classList.toggle('animate-spin', sincronizando);
  if (sincronizando) {
    icono.textContent = 'sync';
    setPillTexto('Enviando...', porEnviar);
    pill.style.background = '#E0F7FB';
    pill.style.color = '#00667A';
  } else if (offline) {
    icono.textContent = 'wifi_off';
    setPillTexto('Sin internet', porEnviar);
    pill.style.background = '#FEF3C7';
    pill.style.color = '#92400E';
  } else if (sinServidor) {
    icono.textContent = 'cloud_off';
    setPillTexto('Sin servidor', porEnviar);
    pill.style.background = '#FFEDD5';
    pill.style.color = '#9A3412';
  } else if (mostrandoCopiaLocal) {
    icono.textContent = 'cloud_off';
    setPillTexto(porEnviar ? 'Copia local' : 'Copia guardada', porEnviar);
    pill.style.background = '#FEF3C7';
    pill.style.color = '#92400E';
  } else if (pendientesConError > 0) {
    icono.textContent = 'error';
    setPillTexto(`${pendientesConError} con error`, porEnviar);
    pill.style.background = '#FEE2E2';
    pill.style.color = '#991B1B';
  } else {
    icono.textContent = 'cloud_upload';
    setPillTexto(porEnviar);
    pill.style.background = '#FFFFFF';
    pill.style.color = '#00667A';
  }

  let detalle = texto.textContent;
  if (offline) detalle = 'Sin conexión a internet en el teléfono.';
  else if (sinServidor) detalle = 'Hay internet en el teléfono, pero el servidor no responde.';
  if (mostrandoCopiaLocal && copiaLocalGuardadaEn) {
    detalle += ` Datos guardados ${formatHaceCuanto(copiaLocalGuardadaEn)}.`;
  }
  if (porEnviar) detalle += ` ${porEnviar}.`;
  pill.title = detalle.trim();
  pill.setAttribute('aria-label', detalle.trim());
}

function mostrarAlertaSinServidor({ enviados = null, pendientes = pendientesCount, detalle = '' } = {}) {
  const guardado = copiaLocalGuardadaEn ? `\nDatos guardados ${formatHaceCuanto(copiaLocalGuardadaEn)}.` : '';
  const resumen = enviados !== null
    ? `Enviados: ${enviados} · Pendientes: ${pendientes}\n\n`
    : '';
  alert(
    resumen +
      'Tu teléfono sí tiene internet, pero el servidor no responde en este momento.' +
      guardado +
      (pendientes > 0 ? `\n${pendientes} registro(s) siguen seguros en el teléfono y esperando para enviarse.` : '') +
      (detalle ? `\nDetalle: ${detalle}` : '') +
      '\n\nPuedes seguir registrando pedidos y pagos. Se enviarán solos cuando el servidor vuelva a estar disponible.'
  );
}

async function onEstadoConexionClick() {
  if (sincronizando) {
    showSuccessToast('Enviando registros pendientes, espera un momento...', { icon: 'sync', duration: 2500 });
    return;
  }
  if (!navigator.onLine) {
    const guardado = copiaLocalGuardadaEn ? `\nDatos guardados ${formatHaceCuanto(copiaLocalGuardadaEn)}.` : '';
    alert(
      'Estás sin internet.' +
        guardado +
        (pendientesCount > 0 ? `\n${pendientesCount} registro(s) siguen seguros en el teléfono y esperando para enviarse.` : '') +
        '\n\nPuedes seguir registrando pedidos y pagos. Se enviarán solos cuando vuelva la señal.'
    );
    return;
  }
  await sincronizarPendientes({ forzarRecarga: true, manual: true });
}

function blobToFile(blob, name) {
  if (blob instanceof File) return blob;
  return new File([blob], name || `foto-${Date.now()}.jpg`, { type: blob.type || 'image/jpeg' });
}

function extensionDesdeMime(mime) {
  const m = String(mime || '').toLowerCase();
  if (m.includes('png')) return 'png';
  if (m.includes('webp')) return 'webp';
  if (m.includes('heic')) return 'heic';
  if (m.includes('heif')) return 'heif';
  if (m.includes('gif')) return 'gif';
  return 'jpg';
}

function normalizarNombreArchivo(name, mime) {
  const base = String(name || '').trim();
  if (base && base.includes('.')) return base;
  return `foto-${Date.now()}.${extensionDesdeMime(mime)}`;
}

async function leerBytesDeBlob(blob) {
  if (typeof blob.arrayBuffer === 'function') {
    try {
      return await blob.arrayBuffer();
    } catch (err) {
      // Respaldo para WebKit/Safari cuando blob.arrayBuffer() falla sobre Blobs de IndexedDB.
      if (typeof FileReader !== 'function') throw err;
    }
  }
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = () => reject(reader.error || new Error('No se pudo leer la foto con FileReader'));
    reader.onabort = () => reject(new Error('Lectura de foto cancelada'));
    reader.readAsArrayBuffer(blob);
  });
}

// Convierte cualquier foto de la bandeja (formato nuevo { buffer, type, name }
// o formato v9 { blob, name }) en una copia fresca en memoria lista para fetch.
// Nunca reutiliza el handle Blob de IndexedDB al subir.
async function leerFotoEnMemoria(foto) {
  try {
    let rawBuffer = null;
    let type = '';
    let name = '';

    if (foto && foto.buffer instanceof ArrayBuffer) {
      rawBuffer = foto.buffer;
      type = foto.type || 'image/jpeg';
      name = foto.name || '';
    } else if (foto && ArrayBuffer.isView(foto.buffer)) {
      rawBuffer = foto.buffer.buffer.slice(foto.buffer.byteOffset, foto.buffer.byteOffset + foto.buffer.byteLength);
      type = foto.type || 'image/jpeg';
      name = foto.name || '';
    } else if (foto && foto.blob instanceof Blob) {
      type = foto.blob.type || foto.type || 'image/jpeg';
      name = foto.name || foto.blob.name || '';
      rawBuffer = await leerBytesDeBlob(foto.blob);
    } else if (foto instanceof Blob) {
      type = foto.type || 'image/jpeg';
      name = foto.name || '';
      rawBuffer = await leerBytesDeBlob(foto);
    } else {
      throw new Error('Formato de foto no válido en la bandeja');
    }

    if (!rawBuffer || rawBuffer.byteLength === 0) {
      throw new Error('La foto guardada está vacía (0 bytes)');
    }

    // Copiar los bytes a un Uint8Array independiente en RAM.
    const bytes = new Uint8Array(rawBuffer.byteLength);
    bytes.set(new Uint8Array(rawBuffer));
    const mimeType = type || 'image/jpeg';
    const fileName = normalizarNombreArchivo(name, mimeType);
    const freshFile = new File([bytes], fileName, { type: mimeType });
    return { file: freshFile, bytes, type: mimeType, name: fileName };
  } catch (err) {
    throw marcarErrorEtapa(
      new Error(`No se pudo leer la foto del teléfono (${err?.name || 'Error'}: ${err?.message || err})`),
      'foto',
      { fotoIlegible: true, cause: err }
    );
  }
}

async function prepararFotoParaBandeja(file) {
  const compressed = await compressImage(file);
  const type = compressed.type || file.type || 'image/jpeg';
  const name = normalizarNombreArchivo(compressed.name || file.name, type);
  const buffer = await leerBytesDeBlob(compressed);
  const copy = new Uint8Array(buffer.byteLength);
  copy.set(new Uint8Array(buffer));
  return { buffer: copy.buffer, type, name };
}

function crearBlobParaVistaFoto(foto) {
  if (!foto) return null;
  if (foto.buffer instanceof ArrayBuffer && foto.buffer.byteLength > 0) {
    return new Blob([foto.buffer], { type: foto.type || 'image/jpeg' });
  }
  if (ArrayBuffer.isView(foto.buffer) && foto.buffer.byteLength > 0) {
    return new Blob([foto.buffer], { type: foto.type || 'image/jpeg' });
  }
  if (foto.blob instanceof Blob) {
    return foto.blob;
  }
  return null;
}

async function guardarFotoEnCache(url, blob, bucket = STORAGE_BUCKET) {
  if (!('caches' in window) || !url || !blob) return;
  // Las fotos de INE son privadas: nunca guardarlas en caché persistente.
  if (bucket === INE_BUCKET || esUrlIne(url)) return;
  try {
    const cache = await caches.open(FOTOS_CACHE_NAME);
    const response = new Response(blob, {
      status: 200,
      headers: { 'Content-Type': blob.type || 'image/jpeg' },
    });
    await cache.put(url, response);
    const keys = await cache.keys();
    if (keys.length > MAX_FOTOS_CACHE) {
      await Promise.all(keys.slice(0, keys.length - MAX_FOTOS_CACHE).map((k) => cache.delete(k)));
    }
  } catch (err) {
    console.warn('No se pudo guardar foto recién subida en caché:', err);
  }
}

function aplicarFiltroCampo(query, column, value) {
  if (value === null || value === undefined || value === '') {
    return query.is(column, null);
  }
  return query.eq(column, value);
}

function buildMatchQuery(item) {
  const selectCols = item.table === 'movimientos'
    ? 'id, array_urls_fotos, url_foto, created_at'
    : 'id, url_ine, created_at';
  let query = getSupabase().from(item.table).select(selectCols).order('id', { ascending: false }).limit(200);
  const p = item.payload || {};
  if (item.table === 'movimientos') {
    query = query.eq('cliente', p.cliente).eq('tipo', p.tipo).eq('monto', p.monto);
    query = aplicarFiltroCampo(query, 'descripcion', p.descripcion);
    query = aplicarFiltroCampo(query, 'fecha', p.fecha);
    query = aplicarFiltroCampo(query, 'hora', p.hora);
  } else {
    query = query.eq('nombre_nuevo', p.nombre_nuevo);
    query = aplicarFiltroCampo(query, 'telefono', p.telefono);
    query = aplicarFiltroCampo(query, 'correo', p.correo);
    query = aplicarFiltroCampo(query, 'recomendador', p.recomendador);
  }
  return query;
}

async function obtenerCoincidencias(item) {
  try {
    const { data, error } = await buildMatchQuery(item);
    if (error) throw error;
    return data || [];
  } catch (err) {
    throw marcarErrorEtapa(err, 'consulta');
  }
}

function filaTieneUrlFoto(row, table, url) {
  if (!row || !url) return false;
  if (table === 'movimientos') {
    if (row.url_foto === url) return true;
    return Array.isArray(row.array_urls_fotos) && row.array_urls_fotos.includes(url);
  }
  return row.url_ine === url;
}

// Busca si un registro ya llegó al servidor (p. ej. se insertó pero la
// respuesta se perdió al cortarse la señal) para no duplicarlo al reintentar.
// Prioridad:
// 1) Si tiene fotos subidas, la URL generada es única por registro.
// 2) Si tiene snapshot previo al insert (knownIds), solo cuenta una fila NUEVA
//    que no existía antes de intentar este insert. Así dos pedidos idénticos
//    encolados se envían los dos sin perder ninguno.
// 3) Respaldo para items antiguos de la bandeja guardados antes de este cambio.
async function registroYaExiste(item, claimedLegacyIds = null) {
  if (!item.insertIntentadoEn) return false;
  const rows = await obtenerCoincidencias(item);

  const uploadedUrls = Array.isArray(item.uploadedUrls) ? item.uploadedUrls.filter(Boolean) : [];
  if (uploadedUrls.length > 0) {
    return rows.some((row) => filaTieneUrlFoto(row, item.table, uploadedUrls[0]));
  }

  if (item.preInsertSnapshot) {
    const knownSet = new Set(Array.isArray(item.knownIds) ? item.knownIds : []);
    const knownMaxId = Number(item.knownMaxId) || 0;
    const truncated = Boolean(item.knownTruncated);
    return rows.some((row) => {
      if (knownSet.has(row.id)) return false;
      if (truncated && Number(row.id) <= knownMaxId) return false;
      return true;
    });
  }

  // Compatibilidad con registros ya guardados en teléfonos sin preInsertSnapshot
  const desdeMs = item.insertIntentadoEn - 2 * 60 * 1000;
  const baseServidor = item.table === 'movimientos' ? movimientosServidor : asociadosServidor;
  const idsAnteriores = new Set(
    (baseServidor || [])
      .filter((r) => {
        const ts = r.created_at ? new Date(r.created_at).getTime() : 0;
        return ts && ts < desdeMs;
      })
      .map((r) => r.id)
  );
  const coincidencia = rows.find((row) => {
    const ts = row.created_at ? new Date(row.created_at).getTime() : 0;
    if (!ts || ts < desdeMs) return false;
    if (idsAnteriores.has(row.id)) return false;
    if (claimedLegacyIds && claimedLegacyIds.has(row.id)) return false;
    return true;
  });
  if (coincidencia && claimedLegacyIds) claimedLegacyIds.add(coincidencia.id);
  return Boolean(coincidencia);
}

// Sube las fotos que falten (una a la vez, copiando bytes a memoria) y crea el
// registro. Si viene de la bandeja de salida, guarda el progreso tras cada foto
// y vuelve a leer el registro de IndexedDB para no reutilizar handles antiguos.
async function enviarRegistro(item, { persistir = false, claimedLegacyIds = null } = {}) {
  let actual = item;
  if (persistir && actual.localId != null && typeof window.BMStore?.outboxGet === 'function') {
    const fresco = await window.BMStore.outboxGet(actual.localId);
    if (fresco) actual = fresco;
  }

  if (await registroYaExiste(actual, claimedLegacyIds)) return { yaExistia: true };

  actual.uploadedUrls = Array.isArray(actual.uploadedUrls) ? [...actual.uploadedUrls] : [];
  while (Array.isArray(actual.photos) && actual.photos.length > 0) {
    // Releer antes de la siguiente foto para evitar Blobs antiguos tras outboxPut en WebKit.
    if (persistir && actual.localId != null && typeof window.BMStore?.outboxGet === 'function') {
      const fresco = await window.BMStore.outboxGet(actual.localId);
      if (fresco) actual = fresco;
      if (!Array.isArray(actual.photos) || actual.photos.length === 0) break;
    }

    const fotoEnMemoria = await leerFotoEnMemoria(actual.photos[0]);
    let url = '';
    try {
      url = await uploadToStorage(fotoEnMemoria.file, actual.bucket, {
        bytes: fotoEnMemoria.bytes,
        contentType: fotoEnMemoria.type,
      });
    } catch (err) {
      throw marcarErrorEtapa(err, 'foto');
    } finally {
      // Liberar referencias grandes antes de continuar con la siguiente foto.
      fotoEnMemoria.file = null;
      fotoEnMemoria.bytes = null;
    }

    const siguienteEstado = {
      ...actual,
      uploadedUrls: [...(actual.uploadedUrls || []), url],
      photos: actual.photos.slice(1),
    };
    if (persistir) {
      try {
        await window.BMStore.outboxPut(siguienteEstado);
      } catch (err) {
        // No mutar actual si falló el guardado de progreso: se reintentará seguro sin perder ni duplicar.
        throw marcarErrorEtapa(err, 'progreso');
      }
    } else {
      // Propagar progreso al objeto original por si falla una foto siguiente o el insert
      // y guardarRegistro lo guarda en la bandeja sin perder fotos ya subidas.
      Object.assign(item, siguienteEstado);
    }
    actual = siguienteEstado;
  }

  const payload = { ...actual.payload };
  if (actual.photoField === 'url_ine') {
    payload.url_ine = actual.uploadedUrls[0] || payload.url_ine || null;
  } else {
    payload.array_urls_fotos = [...(payload.array_urls_fotos || []), ...actual.uploadedUrls];
  }

  if (!actual.preInsertSnapshot) {
    const prevRows = await obtenerCoincidencias(actual);
    actual = {
      ...actual,
      knownIds: prevRows.map((r) => r.id),
      knownMaxId: prevRows.reduce((max, r) => Math.max(max, Number(r.id) || 0), 0),
      knownTruncated: prevRows.length >= 200,
      preInsertSnapshot: true,
    };
  }
  actual = { ...actual, insertIntentadoEn: Date.now() };
  if (persistir) {
    try {
      await window.BMStore.outboxPut(actual);
    } catch (err) {
      throw marcarErrorEtapa(err, 'progreso');
    }
  } else {
    // Propagar snapshot al objeto original por si guardarRegistro lo manda a la bandeja.
    Object.assign(item, actual);
  }

  let insertError = null;
  try {
    const { error } = await getSupabase().from(actual.table).insert(payload);
    insertError = error || null;
  } catch (err) {
    insertError = err;
  }
  if (insertError) {
    const wrapped = marcarErrorEtapa(insertError, 'insercion');
    if (isDefinitiveClientError(wrapped)) {
      const limpio = {
        ...actual,
        insertIntentadoEn: null,
        preInsertSnapshot: false,
        knownIds: undefined,
        knownMaxId: undefined,
        knownTruncated: undefined,
      };
      if (persistir) await window.BMStore.outboxPut(limpio).catch(() => {});
      else Object.assign(item, limpio);
    }
    throw wrapped;
  }
  return { yaExistia: false };
}

// Punto único para crear registros. Intenta enviarlo ya; si no hay señal,
// el servidor no responde o ya hay registros pendientes para esa tabla,
// lo guarda en el teléfono (orden FIFO). Devuelve { enCola: boolean }.
async function guardarRegistro({ table, payload, files = [], bucket = STORAGE_BUCKET, photoField = 'array_urls_fotos' }) {
  const photos = [];
  for (const file of files) {
    photos.push(await prepararFotoParaBandeja(file));
  }
  const item = { table, payload, photos, bucket, photoField, uploadedUrls: [] };

  let hayPendientesMismaTabla = false;
  let motivoCola = '';
  if (window.BMStore) {
    const pendientes = await window.BMStore.outboxList();
    hayPendientesMismaTabla = pendientes.some((it) => it.table === table);
  }

  if (navigator.onLine && !servidorInaccesible && !hayPendientesMismaTabla) {
    try {
      await enviarRegistro(item);
      marcarEstadoServidor(true);
      return { enCola: false, motivo: '' };
    } catch (err) {
      if (!isNetworkError(err)) throw err;
      const info = resumirErrorTecnico(err);
      item.ultimoError = info.detalle;
      item.ultimaEtapa = info.etapa;
      item.ultimoDetalle = info.linea;
      item.intentos = (item.intentos || 0) + 1;
      // Si el insert ya se intentó y se perdió la respuesta, siempre guardar en la
      // bandeja con su snapshot previo para conciliar sin duplicar ni perder el pedido.
      if (item.insertIntentadoEn) {
        motivoCola = 'reintento';
        console.warn('Respuesta perdida tras intentar insert; se guarda en bandeja para conciliar:', err);
      } else {
        const servidorVivo = await comprobarServidorDisponible();
        if (servidorVivo) {
          motivoCola = 'reintento';
          console.warn('Fallo pasajero al guardar con servidor activo; se guarda en bandeja para reintentar:', err);
        } else {
          if (navigator.onLine) marcarEstadoServidor(false);
          motivoCola = navigator.onLine ? 'sin_servidor' : 'sin_internet';
          console.warn('Sin conexión con el servidor al guardar; se guarda en el teléfono:', err);
        }
      }
    }
  } else if (hayPendientesMismaTabla && getEstadoConexion() === 'online') {
    motivoCola = 'cola';
  }

  if (!window.BMStore) throw new Error('No se pudo guardar sin internet en este navegador.');
  await window.BMStore.outboxAdd(item);
  await rebuildDatosConPendientes();
  updateEstadoConexion();
  if (hayPendientesMismaTabla && getEstadoConexion() === 'online') {
    sincronizarPendientes();
  }
  return { enCola: true, motivo: motivoCola || getEstadoConexion() };
}

function toastGuardadoEnTelefono(motivo = '') {
  const tipo = motivo || getEstadoConexion();
  if (tipo === 'reintento' || tipo === 'cola') {
    const msg = tipo === 'cola'
      ? 'Hay envíos pendientes: guardado en el teléfono para enviarse en orden.'
      : 'No se pudo enviar ahora: guardado en el teléfono para reintentar.';
    showSuccessToast(msg, { duration: 4500, icon: 'cloud_upload' });
    return;
  }
  const msg = tipo === 'sin_servidor'
    ? 'Servidor no disponible: guardado en el teléfono. Se enviará solo.'
    : 'Sin internet: guardado en el teléfono. Se enviará solo.';
  showSuccessToast(msg, {
    duration: 4500,
    icon: tipo === 'sin_servidor' ? 'cloud_off' : 'wifi_off',
  });
}

async function sincronizarPendientes({ forzarRecarga = false, manual = false } = {}) {
  if (sincronizando) {
    if (manual) showSuccessToast('Enviando registros pendientes, espera un momento...', { icon: 'sync', duration: 2500 });
    return;
  }
  if (!navigator.onLine) {
    updateEstadoConexion();
    if (manual) {
      showSuccessToast('Sin internet. Tus registros siguen guardados.', { icon: 'wifi_off', duration: 3000 });
    }
    return;
  }
  if (!isAdminAuthenticated || !window.BMStore) {
    if (manual) {
      showSuccessToast('Inicia sesión para sincronizar con el servidor.', { icon: 'lock', duration: 3000 });
    }
    return;
  }

  const items = await window.BMStore.outboxList();
  pendientesCount = items.length;
  if (items.length === 0) {
    updateEstadoConexion();
    if (forzarRecarga || mostrandoCopiaLocal || servidorInaccesible) {
      await Promise.all([fetchMovimientos(), fetchAsociados()]);
      if (manual) {
        if (servidorInaccesible) {
          mostrarAlertaSinServidor();
        } else {
          showSuccessToast('Conectado al servidor. Datos actualizados.', { icon: 'cloud_done' });
        }
      }
    } else if (manual) {
      showSuccessToast('Todo al día. No hay registros pendientes.', { icon: 'cloud_done' });
    }
    return;
  }

  // Renueva el token si venció mientras no había señal.
  let sessionData = null;
  let sessionError = null;
  try {
    const res = await getSupabase().auth.getSession();
    sessionData = res?.data || null;
    sessionError = res?.error || null;
  } catch (err) {
    sessionError = err;
  }
  if (sessionError || !sessionData?.session) {
    if (isNetworkError(sessionError)) {
      const servidorVivo = await comprobarServidorDisponible();
      if (!servidorVivo) {
        if (navigator.onLine) marcarEstadoServidor(false);
        updateEstadoConexion();
        if (manual) {
          const info = resumirErrorTecnico(sessionError, 'sesion');
          mostrarAlertaSinServidor({ enviados: 0, pendientes: items.length, detalle: info.linea });
        }
        return;
      }
      if (manual) {
        const info = resumirErrorTecnico(sessionError, 'sesion');
        alert(
          `Enviados: 0 · Pendientes: ${items.length}\n\n` +
            'El servidor sí responde, pero no se pudo renovar tu sesión.\n' +
            `Detalle: ${info.linea}`
        );
      }
      return;
    }
    showLoginScreen(`Inicia sesión para enviar ${items.length} registro(s) guardados en el teléfono.`);
    return;
  }

  sincronizando = true;
  updateEstadoConexion();
  let enviados = 0;
  let cortoPorRed = false;
  let detalleCorte = '';
  const errores = [];
  const claimedLegacyIds = new Set();
  try {
    for (const item of items) {
      try {
        await enviarRegistro(item, { persistir: true, claimedLegacyIds });
        await window.BMStore.outboxDelete(item.localId);
        enviados++;
      } catch (err) {
        const info = resumirErrorTecnico(err);
        if (isNetworkError(err)) {
          const servidorVivo = await comprobarServidorDisponible();
          if (!servidorVivo) {
            cortoPorRed = true;
            detalleCorte = info.linea;
            if (navigator.onLine) marcarEstadoServidor(false);
            break; // El servidor de verdad no responde: reintentar después.
          }
          // El servidor sí responde: el error pertenece solo a este registro.
          marcarEstadoServidor(true);
        }
        console.error('No se pudo enviar registro pendiente:', info.linea, err);
        const existente = (typeof window.BMStore.outboxGet === 'function'
          ? await window.BMStore.outboxGet(item.localId)
          : null) || item;
        const actualizado = {
          ...existente,
          ultimoError: info.detalle,
          ultimaEtapa: info.etapa,
          ultimoDetalle: info.linea,
          fotoIlegible: Boolean(err?.fotoIlegible),
          intentos: (existente.intentos || 0) + 1,
        };
        await window.BMStore.outboxPut(actualizado).catch(() => {});
        errores.push(actualizado);
      }
    }
    if (!cortoPorRed) {
      marcarEstadoServidor(true);
    }
  } finally {
    sincronizando = false;
    await rebuildDatosConPendientes({ podarIne: cortoPorRed });
    updateEstadoConexion();
  }

  const faltan = pendientesCount;
  if (!cortoPorRed && (enviados > 0 || forzarRecarga || mostrandoCopiaLocal)) {
    await Promise.all([fetchMovimientos(), fetchAsociados()]);
  }
  if (enviados > 0 && !cortoPorRed && errores.length === 0) {
    showSuccessToast(`${enviados} registro(s) enviados`, { icon: 'cloud_done' });
  }
  if (cortoPorRed && manual) {
    if (navigator.onLine) {
      mostrarAlertaSinServidor({ enviados, pendientes: faltan, detalle: detalleCorte });
    } else {
      alert(
        `Enviados: ${enviados} · Pendientes: ${faltan}\n\n` +
          'Se perdió la conexión a internet. Tus registros siguen guardados en el teléfono.' +
          (detalleCorte ? `\nDetalle: ${detalleCorte}` : '')
      );
    }
  }
  if (errores.length > 0 && manual) {
    const primero = errores[0];
    const tieneIlegible = errores.some((e) => e.fotoIlegible);
    const nota = tieneIlegible
      ? 'Una foto guardada no se pudo leer. No se borró ni se envió sin ella; usa "Resolver" en el registro para decidir si omitirla o descartarlo. Los demás registros sí continuaron.'
      : 'Los demás registros sí continuaron. Estos siguen guardados en el teléfono.';
    alert(
      `Enviados: ${enviados} · Pendientes: ${faltan}\n\n` +
        `${errores.length} registro(s) tuvieron un error.\n${nota}\n\n` +
        `Detalle: ${primero.ultimoDetalle || primero.ultimoError}`
    );
  } else if (errores.length > 0 && (enviados > 0 || errores.some((e) => e.fotoIlegible))) {
    const tieneIlegible = errores.some((e) => e.fotoIlegible);
    const msg = tieneIlegible
      ? `${enviados > 0 ? `${enviados} enviados · ` : ''}${faltan} pendientes (foto ilegible)`
      : `${enviados} enviados · ${faltan} pendientes`;
    showSuccessToast(msg, { icon: 'cloud_upload', duration: 4000 });
  }
}

function revokeOutboxPhotoUrls(table = null) {
  for (const [key, entry] of outboxPhotoUrls.entries()) {
    if (table && entry.table !== table) continue;
    entry.urls.forEach((url) => {
      try { URL.revokeObjectURL(url); } catch {}
    });
    outboxPhotoUrls.delete(key);
  }
}

function getOutboxBlobUrls(item) {
  const photos = Array.isArray(item.photos) ? item.photos : [];
  if (!photos.length) return [];
  const urls = [];
  photos.forEach((foto) => {
    const vistaBlob = crearBlobParaVistaFoto(foto);
    if (vistaBlob) {
      urls.push(URL.createObjectURL(vistaBlob));
    }
  });
  if (urls.length) {
    outboxPhotoUrls.set(item.localId, { table: item.table, urls });
  }
  return urls;
}

// Registros en cola convertidos al formato de la tabla, para que cuenten en
// saldos y listas mientras se envían. Usan id negativo para distinguirlos.
// Incluye también las fotos locales (Blob o ArrayBuffer) para que se vean antes de subir.
function pendientesComoFilas(items, table) {
  revokeOutboxPhotoUrls(table);
  return items
    .filter((it) => it.table === table)
    .map((it) => {
      const blobUrls = getOutboxBlobUrls(it);
      const uploadedUrls = Array.isArray(it.uploadedUrls) ? it.uploadedUrls.filter(Boolean) : [];
      if (table === 'asociados') {
        const ineUrl = uploadedUrls[0] || it.payload.url_ine || blobUrls[0] || null;
        return {
          ...it.payload,
          id: -it.localId,
          created_at: new Date(it.createdAt || Date.now()).toISOString(),
          url_ine: ineUrl,
          _pendiente: true,
          _fotosPendientes: (it.photos || []).length,
          _fotosLocales: blobUrls,
          _error: it.ultimoError || null,
          _errorDetalle: it.ultimoDetalle || it.ultimoError || null,
          _fotoIlegible: Boolean(it.fotoIlegible),
        };
      }
      const urlsBase = Array.isArray(it.payload.array_urls_fotos) ? it.payload.array_urls_fotos : [];
      return {
        ...it.payload,
        id: -it.localId,
        created_at: new Date(it.createdAt || Date.now()).toISOString(),
        array_urls_fotos: [...urlsBase, ...uploadedUrls, ...blobUrls],
        _pendiente: true,
        _fotosPendientes: (it.photos || []).length,
        _fotosLocales: blobUrls,
        _error: it.ultimoError || null,
        _errorDetalle: it.ultimoDetalle || it.ultimoError || null,
        _fotoIlegible: Boolean(it.fotoIlegible),
      };
    })
    .reverse();
}

async function rebuildAsociadosConPendientes(items = null) {
  const lista = items || (await window.BMStore?.outboxList()) || [];
  pendientesCount = lista.length;
  pendientesConError = lista.filter((it) => Boolean(it.ultimoError || it.ultimoDetalle || it.fotoIlegible)).length;
  asociadosData = [...pendientesComoFilas(lista, 'asociados'), ...asociadosServidor];
  podarIneCacheMemoria();
  renderAsociados();
}

async function rebuildDatosConPendientes({ podarIne = true } = {}) {
  const items = (await window.BMStore?.outboxList()) || [];
  pendientesCount = items.length;
  pendientesConError = items.filter((it) => Boolean(it.ultimoError || it.ultimoDetalle || it.fotoIlegible)).length;
  movimientosData = [...pendientesComoFilas(items, 'movimientos'), ...movimientosServidor];
  asociadosData = [...pendientesComoFilas(items, 'asociados'), ...asociadosServidor];
  if (podarIne) podarIneCacheMemoria();
  invalidateClientesCache();
  refreshClienteDatalist();
  renderClientes();
  renderPedidosSemanales();
  renderHistorialSemanas();
  updateCharts();
  renderGamificacion();
  renderAsociados();
}

async function resolverFotoIlegible(idNegativo) {
  const localId = -idNegativo;
  const item = typeof window.BMStore?.outboxGet === 'function'
    ? await window.BMStore.outboxGet(localId)
    : ((await window.BMStore?.outboxList()) || []).find((it) => it.localId === localId);
  if (!item) return;

  const detalle = item.ultimoDetalle || item.ultimoError || 'No se pudo leer la foto.';
  const omitir = confirm(
    'No se pudo leer una foto guardada en el teléfono.\n\n' +
      `Detalle: ${detalle}\n\n` +
      'Aceptar = omitir SOLO esa foto ilegible y enviar el registro.\n' +
      'Cancelar = mantener el registro y la foto tal como están.'
  );
  if (!omitir) return;

  const actualizado = {
    ...item,
    photos: Array.isArray(item.photos) ? item.photos.slice(1) : [],
    fotoIlegible: false,
    ultimoError: null,
    ultimaEtapa: null,
    ultimoDetalle: null,
  };
  await window.BMStore.outboxPut(actualizado);
  await rebuildDatosConPendientes();
  updateEstadoConexion();
  await sincronizarPendientes({ manual: true });
}

async function descartarPendiente(idNegativo) {
  const localId = -idNegativo;
  const ok = confirm('Este registro todavía no se envía al servidor.\n\n¿Quieres descartarlo? No se podrá recuperar.');
  if (!ok) return;
  await window.BMStore.outboxDelete(localId);
  await rebuildDatosConPendientes();
  updateEstadoConexion();
  showSuccessToast('Registro descartado');
}

function avisoPendiente() {
  alert('Este registro está guardado en el teléfono y todavía no se envía.\nPodrás editarlo cuando se envíe (cuando el servidor vuelva a responder).');
}

function initModoSinConexion() {
  document.getElementById('estado-conexion')?.addEventListener('click', onEstadoConexionClick);
  window.addEventListener('online', () => {
    updateEstadoConexion();
    showSuccessToast('Conexión detectada. Comprobando servidor...', { icon: 'sync', duration: 2500 });
    sincronizarPendientes({ forzarRecarga: true });
  });
  window.addEventListener('offline', () => {
    updateEstadoConexion();
    showSuccessToast('Sin internet. Puedes seguir registrando; se enviará después.', { duration: 4500, icon: 'wifi_off' });
  });
  // Reintento periódico por si el evento "online" no se dispara o el servidor vuelve.
  setInterval(() => {
    if (navigator.onLine && (pendientesCount > 0 || servidorInaccesible || mostrandoCopiaLocal)) {
      sincronizarPendientes();
    }
  }, 60 * 1000);
  document.addEventListener('visibilitychange', () => {
    if (
      document.visibilityState === 'visible' &&
      navigator.onLine &&
      (pendientesCount > 0 || mostrandoCopiaLocal || servidorInaccesible)
    ) {
      sincronizarPendientes();
    }
  });
  contarPendientes().then(updateEstadoConexion);
}

// ============================================
// Tamaño de letra
// ============================================
function initTamanoLetra() {
  const prefs = window.BM_TEXT_SIZE;
  if (!prefs) return;
  const etiquetas = { normal: 'Normal', grande: 'Grande', 'muy-grande': 'Enorme' };

  const pintar = () => {
    const actual = prefs.get();
    document.querySelectorAll('.opcion-tamano').forEach((btn) => {
      const activo = btn.dataset.size === actual;
      btn.setAttribute('aria-checked', String(activo));
      btn.style.borderColor = activo ? '#00B2E3' : '#E5E7EB';
      btn.style.background = activo ? '#E0F7FB' : '#FFFFFF';
      btn.style.color = activo ? '#00667A' : '#6B7280';
    });
  };

  document.getElementById('btn-tamano-letra')?.addEventListener('click', () => {
    const nuevo = prefs.next();
    showSuccessToast(`Letra: ${etiquetas[nuevo]}`, { duration: 1500 });
  });
  document.getElementById('selector-tamano-letra')?.addEventListener('click', (event) => {
    const btn = event.target.closest('.opcion-tamano');
    if (btn) prefs.set(btn.dataset.size);
  });
  window.addEventListener('bm:text-size', () => {
    pintar();
    // Chart.js dibuja en canvas (px): se recalculan fuentes y tamaño.
    try {
      updateCharts();
    } catch (err) {
      console.warn('No se pudieron redibujar gráficas:', err);
    }
  });
  pintar();
}

// ============================================
// Utilidades
// ============================================
async function compressImage(file) {
  if (typeof imageCompression !== 'function') {
    throw new Error('La compresión de imágenes no se cargó. Recarga la página.');
  }
  return imageCompression(file, {
    maxSizeMB: 0.5,
    maxWidthOrHeight: 1280,
    useWebWorker: true,
    // Por defecto el worker descarga la librería de jsdelivr: sin internet fallaría.
    libURL: new URL('vendor/browser-image-compression-2.0.1.js', document.baseURI).href,
  });
}

function generateFileName(originalName, mimeType = '') {
  const raw = String(originalName || '');
  const ext = raw.includes('.')
    ? raw.split('.').pop().replace(/[^a-z0-9]/gi, '').toLowerCase() || extensionDesdeMime(mimeType)
    : extensionDesdeMime(mimeType);
  return `${Date.now()}-${Math.random().toString(36).slice(2, 9)}.${ext}`;
}

function escapeHtml(str) {
  if (str == null) return '';
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function formatFecha(fecha) {
  if (!fecha) return '—';
  const date = new Date(fecha.includes('T') ? fecha : `${fecha}T00:00:00`);
  return date.toLocaleDateString('es-MX', {
    day: '2-digit',
    month: 'short',
    year: 'numeric',
  });
}

function formatHora(hora) {
  if (!hora) return '—';
  const [h, m] = hora.split(':');
  return `${h}:${m} hrs`;
}

function normalizeDate(value) {
  if (!value) return '';
  return String(value).split('T')[0];
}

function parseLocalDate(value) {
  if (!value) return null;
  const str = String(value).split('T')[0];
  const [y, m, d] = str.split('-').map(Number);
  if (!y || !m || !d) return null;
  return new Date(y, m - 1, d);
}

function formatDateKey(date) {
  const y = date.getFullYear();
  const mm = String(date.getMonth() + 1).padStart(2, '0');
  const dd = String(date.getDate()).padStart(2, '0');
  return `${y}-${mm}-${dd}`;
}

function getTodayLocalDateString() {
  return formatDateKey(new Date());
}

function isDateInRange(dateValue, inicio, fin) {
  const d = parseLocalDate(dateValue);
  if (!d) return false;
  const t = d.getTime();
  return t >= inicio.getTime() && t <= fin.getTime();
}

function matchesName(text, query) {
  if (!query) return true;
  return (text || '').toLowerCase().includes(query.toLowerCase());
}

function matchesDate(recordDate, filterDate) {
  if (!filterDate) return true;
  return normalizeDate(recordDate) === filterDate;
}

function getInitials(nombre) {
  if (!nombre) return '?';
  const raw = String(nombre)
    .split(' ')
    .filter(Boolean)
    .slice(0, 2)
    .map((part) => part[0].toUpperCase())
    .join('');
  return escapeHtml(raw || '?');
}

function formatMoney(total) {
  return new Intl.NumberFormat('es-MX', {
    style: 'currency',
    currency: 'MXN',
  }).format(total);
}

function getMovimientoFecha(mov) {
  return mov.fecha || mov.created_at;
}

// Devuelve un timestamp numérico (ms) basado en la fecha efectiva (fecha + hora).
// Permite ordenar movimientos cronológicamente de forma real incluso si un pago
// o pedido fue cargado retroactivamente.
function getMovimientoDateTime(mov) {
  if (!mov) return 0;
  if (typeof mov._ts === 'number') return mov._ts;

  const fechaStr = normalizeDate(mov.fecha || mov.created_at);
  let horaStr = mov.hora || '';
  if (!horaStr && mov.created_at) {
    const d = new Date(mov.created_at);
    if (!Number.isNaN(d.getTime())) {
      horaStr = d.toTimeString().slice(0, 8);
    }
  }
  if (!horaStr) horaStr = '00:00:00';

  const combined = new Date(`${fechaStr}T${horaStr}`);
  const ts = combined.getTime();
  if (!Number.isNaN(ts)) {
    mov._ts = ts;
    return ts;
  }

  const fallback = new Date(mov.created_at || mov.fecha).getTime();
  const res = Number.isNaN(fallback) ? 0 : fallback;
  mov._ts = res;
  return res;
}

function setButtonLoading(button, isLoading, loadingText = 'Cargando...') {
  if (!button) return;
  if (isLoading) {
    button.dataset.originalHtml = button.innerHTML;
    button.disabled = true;
    button.innerHTML = loadingText;
  } else {
    button.disabled = false;
    if (button.dataset.originalHtml) {
      button.innerHTML = button.dataset.originalHtml;
    }
  }
}

function formatFriendlyError(err, fallback = 'Ocurrió un error inesperado.') {
  if (!err) return fallback;
  const msg = err.message || String(err);
  if (/failed to fetch|networkerror|load failed/i.test(msg)) {
    return 'Sin conexión o servidor no disponible. Revisa tu internet e intenta de nuevo.';
  }
  if (/supabase no se cargó|compresión de imágenes no se cargó/i.test(msg)) {
    return msg;
  }
  return msg || fallback;
}

function debounce(fn, delay) {
  let timer;
  return (...args) => {
    clearTimeout(timer);
    timer = setTimeout(() => fn(...args), delay);
  };
}

function showSuccessToast(message = 'Guardado', options = {}) {
  const container = document.getElementById('toast-container');
  if (!container) return;

  const toast = document.createElement('div');
  toast.className = 'success-toast';
  if (options.actionLabel) toast.classList.add('has-action');

  toast.innerHTML = `
    <div class="flex items-center gap-2">
      <span class="material-symbols-outlined toast-icon">${escapeHtml(options.icon || 'check_circle')}</span>
      <span class="toast-text">${escapeHtml(message)}</span>
    </div>
  `;

  if (options.actionLabel && typeof options.onAction === 'function') {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'toast-action-btn';
    btn.textContent = options.actionLabel;
    btn.addEventListener('click', () => {
      options.onAction();
      toast.classList.add('hide');
      toast.classList.remove('show');
      setTimeout(() => toast.remove(), 300);
    });
    toast.appendChild(btn);
  }

  container.appendChild(toast);
  requestAnimationFrame(() => toast.classList.add('show'));

  const duration = options.duration || (options.actionLabel ? 5500 : 2200);
  setTimeout(() => {
    if (!toast.isConnected) return;
    toast.classList.add('hide');
    toast.classList.remove('show');
    setTimeout(() => toast.remove(), 300);
  }, duration);
}

async function uploadToStorage(file, bucket = STORAGE_BUCKET, { bytes = null, contentType = '' } = {}) {
  const mime = contentType || file?.type || 'image/jpeg';
  const fileName = generateFileName(file?.name, mime);
  const { error } = await getSupabase().storage.from(bucket).upload(fileName, file, {
    cacheControl: '3600',
    upsert: false,
    contentType: mime,
  });
  if (error) throw error;

  const { data } = getSupabase().storage.from(bucket).getPublicUrl(fileName);
  const cacheBlob = bytes ? new Blob([bytes], { type: mime }) : file;
  if (bucket === INE_BUCKET) {
    // Mantener solo en memoria para mostrarla sin volver a descargar ni persistirla.
    guardarIneEnMemoria(data.publicUrl, cacheBlob);
  } else {
    await guardarFotoEnCache(data.publicUrl, cacheBlob, bucket);
  }
  return data.publicUrl;
}

function dispararDescargaUrl(href, filename, { revocarDespues = false } = {}) {
  const link = document.createElement('a');
  link.href = href;
  link.download = filename || 'foto.jpg';
  document.body.appendChild(link);
  link.click();
  link.remove();
  if (revocarDespues) {
    // Dar tiempo a iOS Safari para iniciar la descarga antes de revocar la URL.
    setTimeout(() => {
      try { URL.revokeObjectURL(href); } catch {}
    }, 1500);
  }
}

async function downloadImage(url, filename) {
  if (!url) return;
  try {
    if (String(url).startsWith('blob:')) {
      dispararDescargaUrl(url, filename);
      return;
    }
    if (esUrlIne(url)) {
      const entry = await obtenerIneObjectUrl(url);
      dispararDescargaUrl(entry.objectUrl, filename);
      return;
    }
    const response = await fetch(url);
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const blob = await response.blob();
    const objectUrl = URL.createObjectURL(blob);
    dispararDescargaUrl(objectUrl, filename, { revocarDespues: true });
  } catch (err) {
    console.warn('No se pudo descargar la imagen:', url, err);
    const status = Number(err?.status || err?.statusCode || 0);
    const msg = esUrlIne(url) && (status === 401 || status === 403 || /sesi[oó]n/i.test(String(err?.message || '')))
      ? 'No se pudo descargar la INE: tu sesión venció, inicia sesión de nuevo.'
      : esUrlIne(url)
        ? 'No se pudo descargar la foto de INE: revisa tu conexión o vuelve a intentar.'
        : 'No se pudo descargar la foto: no está en caché ni responde el servidor.';
    showSuccessToast(msg, {
      icon: 'cloud_off',
      duration: 4000,
    });
  }
}

let visorFotoEstado = { url: '', filename: 'foto.jpg', titulo: 'Foto', pendiente: false };

function setVisorFotoVista(estado) {
  const img = document.getElementById('visor-foto-img');
  const cargando = document.getElementById('visor-foto-cargando');
  const errorBtn = document.getElementById('visor-foto-error');
  if (img) img.classList.toggle('hidden', estado !== 'ok');
  if (cargando) {
    cargando.classList.toggle('hidden', estado !== 'cargando');
    cargando.classList.toggle('flex', estado === 'cargando');
  }
  if (errorBtn) {
    errorBtn.classList.toggle('hidden', estado !== 'error');
    errorBtn.classList.toggle('flex', estado === 'error');
  }
}

async function cargarImagenVisor(url, { forzar = false } = {}) {
  const img = document.getElementById('visor-foto-img');
  if (!img || !url) {
    setVisorFotoVista('error');
    return;
  }
  const token = ++visorCargaToken;
  setVisorFotoVista('cargando');
  img.dataset.fotoSrc = url;
  img.dataset.fotoFailed = '';
  const esPrivada = !visorFotoEstado.pendiente && esUrlIne(url);
  img.dataset.fotoPrivada = esPrivada ? '1' : '';
  img.removeAttribute('src');

  if (esPrivada) {
    try {
      const entry = await obtenerIneObjectUrl(url, { forzar });
      if (token !== visorCargaToken) return;
      img.src = entry.objectUrl;
    } catch (err) {
      if (token !== visorCargaToken) return;
      console.warn('No se pudo cargar la foto de INE en el visor:', err);
      img.dataset.fotoFailed = '1';
      setVisorFotoVista('error');
    }
    return;
  }

  requestAnimationFrame(() => {
    if (token !== visorCargaToken) return;
    img.src = url;
  });
}

function abrirVisorFoto(url, { titulo = 'Foto', filename = 'foto.jpg', pendiente = false } = {}) {
  const modal = document.getElementById('modal-visor-foto');
  if (!modal || !url) return;

  visorFotoEstado = { url, filename: filename || 'foto.jpg', titulo: titulo || 'Foto', pendiente: Boolean(pendiente) };
  const tituloEl = document.getElementById('visor-foto-titulo');
  const badgeEl = document.getElementById('visor-foto-badge');
  if (tituloEl) tituloEl.textContent = visorFotoEstado.titulo;
  if (badgeEl) badgeEl.classList.toggle('hidden', !visorFotoEstado.pendiente);

  modal.classList.remove('hidden');
  modal.classList.add('flex');
  document.body.style.overflow = 'hidden';
  cargarImagenVisor(url);
}

function cerrarVisorFoto() {
  const modal = document.getElementById('modal-visor-foto');
  const img = document.getElementById('visor-foto-img');
  if (!modal) return;
  visorCargaToken++;
  modal.classList.add('hidden');
  modal.classList.remove('flex');
  if (img) {
    img.removeAttribute('src');
    img.dataset.fotoSrc = '';
    img.dataset.fotoFailed = '';
    img.dataset.fotoPrivada = '';
  }
  if (document.getElementById('modal-editar')?.classList.contains('hidden')) {
    document.body.style.overflow = '';
  }
  visorFotoEstado = { url: '', filename: 'foto.jpg', titulo: 'Foto', pendiente: false };
}

function initVisorFoto() {
  const modal = document.getElementById('modal-visor-foto');
  const img = document.getElementById('visor-foto-img');
  if (!modal) return;

  document.getElementById('visor-foto-cerrar')?.addEventListener('click', cerrarVisorFoto);
  document.getElementById('visor-foto-btn-cerrar')?.addEventListener('click', cerrarVisorFoto);
  document.getElementById('visor-foto-descargar')?.addEventListener('click', () => {
    downloadImage(visorFotoEstado.url, visorFotoEstado.filename);
  });
  document.getElementById('visor-foto-error')?.addEventListener('click', () => {
    if (visorFotoEstado.url) cargarImagenVisor(visorFotoEstado.url, { forzar: true });
  });
  modal.addEventListener('click', (event) => {
    if (event.target === modal) cerrarVisorFoto();
  });
  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && !modal.classList.contains('hidden')) cerrarVisorFoto();
  });
  img?.addEventListener('load', () => {
    if (img.getAttribute('src')) setVisorFotoVista('ok');
  });
  img?.addEventListener('error', () => {
    if (img.getAttribute('src')) {
      img.dataset.fotoFailed = '1';
      setVisorFotoVista('error');
    }
  });
}

function esUrlFotoLocal(url, movOAsoc) {
  if (!url) return false;
  if (String(url).startsWith('blob:')) return true;
  return Boolean(Array.isArray(movOAsoc?._fotosLocales) && movOAsoc._fotosLocales.includes(url));
}

function obtenerUrlsFotosMovimiento(mov) {
  const seen = new Set();
  const urls = [];
  const agregar = (u) => {
    const clean = typeof u === 'string' ? u.trim() : '';
    if (clean && !seen.has(clean)) {
      seen.add(clean);
      urls.push(clean);
    }
  };
  if (mov?.url_foto) agregar(mov.url_foto);
  if (Array.isArray(mov?.array_urls_fotos)) mov.array_urls_fotos.forEach(agregar);
  return urls;
}

function renderFotoThumbHtml({ url, alt, filename, titulo, wrapClass = 'w-12 h-12 rounded-lg', compact = true, pendiente = false }) {
  const safeUrl = escapeHtml(url);
  const safeAlt = escapeHtml(alt || 'Foto');
  const safeFilename = escapeHtml(filename || 'foto.jpg');
  const safeTitulo = escapeHtml(titulo || alt || 'Foto');
  const esPrivada = !pendiente && esUrlIne(url);
  const ineEnMemoria = esPrivada ? ineObjectUrls.get(url) : null;
  const imgSrcAttr = esPrivada
    ? (ineEnMemoria ? `src="${escapeHtml(ineEnMemoria.objectUrl)}" ` : '')
    : `src="${safeUrl}" `;
  const imgHiddenClass = esPrivada && !ineEnMemoria ? 'hidden ' : '';
  const lazyAttr = pendiente || esPrivada ? '' : 'loading="lazy" ';
  const privadaAttr = esPrivada ? 'data-foto-privada="1" ' : '';

  const fallbackContent = compact
    ? `<span class="material-symbols-outlined text-[1rem]" style="color:#9A3412;">cloud_off</span><span class="font-bold leading-tight" style="color:#9A3412;font-size:0.5625rem;">Reintentar</span>`
    : `<span class="material-symbols-outlined text-[1.5rem]" style="color:#9A3412;">cloud_off</span><span class="text-xs font-semibold px-2 text-center" style="color:#9A3412;">Foto no disponible, toca para reintentar</span>`;
  const pendingBadge = pendiente
    ? `<span class="absolute px-1 rounded font-bold" style="bottom:2px;right:2px;font-size:0.5625rem;background:#FEF3C7;color:#92400E;">Local</span>`
    : '';
  const loadingOverlay = esPrivada && !ineEnMemoria
    ? `<div class="foto-cargando absolute inset-0 w-full h-full flex items-center justify-center" style="background: #F3F4F6;"><span class="material-symbols-outlined text-[1.5rem] animate-spin text-[#00B2E3]">progress_activity</span></div>`
    : '';

  return `
    <div class="foto-thumb-wrap relative overflow-hidden ${wrapClass}" style="background: #F3F4F6;">
      <button type="button" class="btn-ver-foto block w-full h-full p-0 border-0 cursor-pointer" style="background: transparent;" data-url="${safeUrl}" data-filename="${safeFilename}" data-titulo="${safeTitulo}" data-pendiente="${pendiente ? '1' : '0'}" aria-label="Ver ${safeAlt}">
        <img class="${imgHiddenClass}w-full h-full object-cover" ${imgSrcAttr}alt="${safeAlt}" ${lazyAttr}data-foto-img="1" data-foto-src="${safeUrl}" ${privadaAttr}>
      </button>
      ${loadingOverlay}
      <button type="button" class="foto-fallback btn-reintentar-foto hidden absolute inset-0 w-full h-full flex-col items-center justify-center gap-0.5 p-1 border-0 cursor-pointer text-center" style="background: #FFEDD5;" title="Foto no disponible, toca para reintentar" aria-label="Foto no disponible, toca para reintentar">
        ${fallbackContent}
      </button>
      ${pendingBadge}
    </div>
  `;
}

function setCargandoFoto(img, cargando) {
  const wrap = img?.closest('.foto-thumb-wrap');
  const loader = wrap?.querySelector('.foto-cargando');
  if (!loader) return;
  loader.classList.toggle('hidden', !cargando);
  loader.classList.toggle('flex', cargando);
}

async function cargarFotoIneElemento(img, { forzar = false } = {}) {
  if (!img || img.dataset.fotoPrivada !== '1') return;
  const rawUrl = img.dataset.fotoSrc;
  if (!rawUrl) return;
  if (!forzar && img.getAttribute('src') && img.dataset.fotoFailed !== '1') return;

  ocultarFallbackFoto(img);
  setCargandoFoto(img, true);
  img.classList.add('hidden');
  img.removeAttribute('src');
  try {
    const entry = await obtenerIneObjectUrl(rawUrl, { forzar });
    if (!img.isConnected || img.dataset.fotoSrc !== rawUrl) return;
    setCargandoFoto(img, false);
    img.classList.remove('hidden');
    img.src = entry.objectUrl;
  } catch (err) {
    if (!img.isConnected || img.dataset.fotoSrc !== rawUrl) return;
    console.warn('No se pudo cargar la foto de INE:', err);
    setCargandoFoto(img, false);
    activarFallbackFoto(img);
  }
}

function cargarFotosIneVisibles(root = document) {
  if (!root) return;
  root.querySelectorAll('img[data-foto-privada="1"]').forEach((img) => {
    if (!img.getAttribute('src') && img.dataset.fotoFailed !== '1') {
      cargarFotoIneElemento(img);
    }
  });
}

function activarFallbackFoto(img) {
  if (!img || img.dataset.fotoFailed === '1') return;
  img.dataset.fotoFailed = '1';
  setCargandoFoto(img, false);
  const wrap = img.closest('.foto-thumb-wrap');
  const openBtn = img.closest('.btn-ver-foto');
  const fallback = wrap?.querySelector('.foto-fallback');
  if (openBtn) openBtn.classList.add('hidden');
  if (fallback) {
    fallback.classList.remove('hidden');
    fallback.classList.add('flex');
  }
}

function ocultarFallbackFoto(img) {
  if (!img) return;
  img.dataset.fotoFailed = '';
  const wrap = img.closest('.foto-thumb-wrap');
  const openBtn = img.closest('.btn-ver-foto');
  const fallback = wrap?.querySelector('.foto-fallback');
  if (openBtn) openBtn.classList.remove('hidden');
  if (fallback) {
    fallback.classList.add('hidden');
    fallback.classList.remove('flex');
  }
}

function reintentarFotoElemento(img) {
  if (!img) return;
  if (img.dataset.fotoPrivada === '1') {
    cargarFotoIneElemento(img, { forzar: true });
    return;
  }
  const src = img.dataset.fotoSrc || img.getAttribute('src');
  if (!src) return;
  ocultarFallbackFoto(img);
  img.removeAttribute('src');
  requestAnimationFrame(() => {
    img.src = src;
  });
}

function reintentarFotosFallidas() {
  document.querySelectorAll('img[data-foto-img="1"][data-foto-failed="1"]').forEach((img) => {
    reintentarFotoElemento(img);
  });
  const visorModal = document.getElementById('modal-visor-foto');
  const visorImg = document.getElementById('visor-foto-img');
  if (visorModal && !visorModal.classList.contains('hidden') && visorImg?.dataset.fotoFailed === '1' && visorFotoEstado.url) {
    cargarImagenVisor(visorFotoEstado.url, { forzar: true });
  }
}

function setupFotoEvents() {
  // Los eventos error/load de <img> no burbujean: usamos fase de captura.
  document.addEventListener('error', (event) => {
    const target = event.target;
    if (target instanceof HTMLImageElement && target.dataset.fotoImg === '1') {
      activarFallbackFoto(target);
    }
  }, true);

  document.addEventListener('load', (event) => {
    const target = event.target;
    if (target instanceof HTMLImageElement && target.dataset.fotoImg === '1') {
      ocultarFallbackFoto(target);
    }
  }, true);

  document.addEventListener('click', (event) => {
    const retryBtn = event.target.closest('.btn-reintentar-foto');
    if (retryBtn) {
      event.preventDefault();
      const wrap = retryBtn.closest('.foto-thumb-wrap');
      const img = wrap?.querySelector('img[data-foto-img="1"]');
      reintentarFotoElemento(img);
      return;
    }

    const verBtn = event.target.closest('.btn-ver-foto');
    if (verBtn) {
      event.preventDefault();
      abrirVisorFoto(verBtn.dataset.url, {
        titulo: verBtn.dataset.titulo || 'Foto',
        filename: verBtn.dataset.filename || 'foto.jpg',
        pendiente: verBtn.dataset.pendiente === '1',
      });
    }
  });
}

function photoActionsHtml(url, filename, compact = false, { titulo = 'Foto', pendiente = false } = {}) {
  const safeUrl = escapeHtml(url);
  const safeName = escapeHtml(filename);
  const safeTitulo = escapeHtml(titulo);
  const btnClass = compact
    ? 'inline-flex items-center gap-1 px-2 py-1 rounded-lg text-[0.75rem] font-semibold text-on-surface-variant hover:bg-surface-container-high transition-colors'
    : 'inline-flex items-center gap-1 px-3 py-1.5 rounded-full text-[0.75rem] font-semibold hover:opacity-90 transition-opacity';
  const btnStyle = compact ? '' : 'background: #E0F7FB; color: #00667A;';

  return `
    <div class="flex flex-wrap gap-1 ${compact ? '' : 'mt-1'}">
      <button type="button" class="${btnClass} btn-ver-foto" data-url="${safeUrl}" data-filename="${safeName}" data-titulo="${safeTitulo}" data-pendiente="${pendiente ? '1' : '0'}" style="${btnStyle}">
        <span class="material-symbols-outlined text-[1rem]">visibility</span>
        Ver
      </button>
      <button type="button" class="${btnClass} btn-download" data-url="${safeUrl}" data-filename="${safeName}" style="${btnStyle}">
        <span class="material-symbols-outlined text-[1rem]">download</span>
        Descargar
      </button>
    </div>
  `;
}

function revokePreviewUrls(key) {
  const urls = previewUrls.get(key) || [];
  urls.forEach((url) => URL.revokeObjectURL(url));
  previewUrls.delete(key);
}

function renderFilePreview(previewId, files) {
  const container = document.getElementById(previewId);
  if (!container) return;

  revokePreviewUrls(previewId);

  if (!files || files.length === 0) {
    container.innerHTML = '';
    container.classList.add('hidden');
    return;
  }

  const urls = [];
  container.innerHTML = Array.from(files)
    .map((file, index) => {
      const url = URL.createObjectURL(file);
      urls.push(url);
      return `
        <div class="relative">
          <img src="${url}" alt="Vista previa ${index + 1}" class="preview-thumb">
          <span class="absolute bottom-1 left-1 right-1 text-[0.75rem] text-white bg-black/60 rounded px-1 truncate">${escapeHtml(file.name)}</span>
        </div>
      `;
    })
    .join('');

  previewUrls.set(previewId, urls);
  container.classList.remove('hidden');
}

function clearFilePreview(previewId, dropzoneId, defaultLabel, multiple = false) {
  revokePreviewUrls(previewId);
  const container = document.getElementById(previewId);
  if (container) {
    container.innerHTML = '';
    container.classList.add('hidden');
  }

  const dropzoneLabel = document.querySelector(`#${dropzoneId} span:last-of-type`);
  if (dropzoneLabel) {
    dropzoneLabel.textContent = defaultLabel || (multiple ? 'Seleccionar Imágenes' : 'Subir Imagen');
  }
}

function autofillPagoFechaHora() {
  const fechaInput = document.getElementById('pago-fecha');
  const horaInput = document.getElementById('pago-hora');
  if (!fechaInput || !horaInput) return;

  const now = new Date();
  const yyyy = now.getFullYear();
  const mm = String(now.getMonth() + 1).padStart(2, '0');
  const dd = String(now.getDate()).padStart(2, '0');
  const hh = String(now.getHours()).padStart(2, '0');
  const min = String(now.getMinutes()).padStart(2, '0');

  fechaInput.value = `${yyyy}-${mm}-${dd}`;
  horaInput.value = `${hh}:${min}`;
}

function setupDropzone(dropzoneId, inputId, previewId, multiple = false) {
  const dropzone = document.getElementById(dropzoneId);
  const input = document.getElementById(inputId);
  if (!dropzone || !input) return;

  dropzone.addEventListener('click', () => input.click());

  input.addEventListener('change', () => {
    const count = input.files?.length || 0;
    const label = dropzone.querySelector('span:last-of-type');

    if (count === 0) {
      clearFilePreview(previewId, dropzoneId, dropzone.dataset.defaultLabel, multiple);
      return;
    }

    if (label) {
      label.textContent = multiple
        ? `${count} imagen${count > 1 ? 'es' : ''} seleccionada${count > 1 ? 's' : ''}`
        : input.files[0].name;
    }

    renderFilePreview(previewId, input.files);
  });
}

function setupDownloadDelegation(containerId) {
  const container = document.getElementById(containerId);
  if (!container) return;

  container.addEventListener('click', async (event) => {
    const button = event.target.closest('.btn-download');
    if (!button) return;
    event.preventDefault();
    await downloadImage(button.dataset.url, button.dataset.filename || 'foto.jpg');
  });
}

function setupFilterListeners({ nombreId, fechaId, limpiarId, onFilter, chipContainerId, setFiltroFn }) {
  document.getElementById(nombreId)?.addEventListener('input', onFilter);
  document.getElementById(fechaId)?.addEventListener('change', onFilter);
  document.getElementById(limpiarId)?.addEventListener('click', () => {
    const nombre = document.getElementById(nombreId);
    const fecha = document.getElementById(fechaId);
    if (nombre) nombre.value = '';
    if (fecha) fecha.value = '';

    if (chipContainerId && setFiltroFn) {
      setFiltroFn('todos');
      const container = document.getElementById(chipContainerId);
      if (container) {
        container.querySelectorAll('.chip-filtro').forEach((c) => c.classList.remove('active'));
        container.querySelector('[data-filtro="todos"]')?.classList.add('active');
      }
    }

    onFilter();
  });
}

function renderEmptyState(container, message) {
  if (!container) return;
  container.innerHTML = `
    <div class="flex flex-col items-center justify-center py-12 text-center">
      <span class="material-symbols-outlined text-[3rem] mb-3" style="color: #66D0F0;">inbox</span>
      <p class="text-sm text-outline max-w-[12.5rem]">${message}</p>
    </div>
  `;
}

// ============================================
// Gráficos (Chart.js 4 UMD)
// ============================================
let chartHistoricoInstance = null;
let chartBarrasInstance = null;
let chartDonaInstance = null;

// Tamaño de letra para Chart.js (dibuja en canvas en px): mínimo legible
// y proporcional al tamaño de letra elegido por el usuario.
function chartFont(basePx) {
  const scale = window.BM_TEXT_SIZE?.scale?.() || 1;
  return Math.round(Math.max(basePx, 11) * scale);
}

function destroyCharts() {
  if (chartHistoricoInstance) {
    try { chartHistoricoInstance.destroy(); } catch {}
    chartHistoricoInstance = null;
  }
  if (chartBarrasInstance) {
    try { chartBarrasInstance.destroy(); } catch {}
    chartBarrasInstance = null;
  }
  if (chartDonaInstance) {
    try { chartDonaInstance.destroy(); } catch {}
    chartDonaInstance = null;
  }
}

function updateCharts() {
  if (typeof Chart === 'undefined') return;

  Chart.defaults.font.family = "'Hanken Grotesk', system-ui, sans-serif";
  Chart.defaults.font.size = chartFont(12);

  const canvasHistorico = document.getElementById('chart-historico');
  const canvasBarras = document.getElementById('chart-barras-semanal');
  const canvasDona = document.getElementById('chart-dona-cartera');

  if (!canvasHistorico || !canvasBarras || !canvasDona) return;

  const prefersReducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  const animationDuration = prefersReducedMotion ? 0 : 400;

  // --- 1. Calcular datos de las últimas 8 semanas ---
  const { inicio: currInicio } = getWeekRange();
  const weekRanges = [];
  for (let i = 7; i >= 0; i--) {
    const wStart = new Date(currInicio);
    wStart.setDate(currInicio.getDate() - i * 7);
    const wEnd = new Date(wStart);
    wEnd.setDate(wStart.getDate() + 6);
    wEnd.setHours(23, 59, 59, 999);
    weekRanges.push({ inicio: wStart, fin: wEnd });
  }

  const labelsSemanas = weekRanges.map((w) => `${formatDateShort(w.inicio)}`);
  const datosVentasSemanales = [];
  const datosCobradoSemanales = [];
  const datosCobrablesSemanales = [];

  weekRanges.forEach((w) => {
    let ventasSemana = 0;
    let cobradoSemana = 0;
    let cobrableSemana = 0;

    movimientosData.forEach((m) => {
      const fechaStr = getMovimientoFecha(m);
      if (isSameWeek(fechaStr, w)) {
        const monto = Number(m.monto) || 0;
        if (m.tipo === 'pedido') {
          ventasSemana += monto;
          if (m.estado !== 'pagado') {
            cobrableSemana += monto;
          }
        } else if (m.tipo === 'pago') {
          cobradoSemana += monto;
        }
      }
    });

    datosVentasSemanales.push(ventasSemana);
    datosCobradoSemanales.push(cobradoSemana);
    datosCobrablesSemanales.push(cobrableSemana);
  });

  // --- Gráfico 1: Histórico de Cobranza (Líneas / Área) ---
  if (chartHistoricoInstance) {
    chartHistoricoInstance.data.labels = labelsSemanas;
    chartHistoricoInstance.data.datasets[0].data = datosCobradoSemanales;
    chartHistoricoInstance.data.datasets[1].data = datosCobrablesSemanales;
    chartHistoricoInstance.update('none');
  } else {
    chartHistoricoInstance = new Chart(canvasHistorico, {
      type: 'line',
      data: {
        labels: labelsSemanas,
        datasets: [
          {
            label: 'Pagos cobrados',
            data: datosCobradoSemanales,
            borderColor: '#00A859',
            backgroundColor: 'rgba(0, 168, 89, 0.12)',
            fill: true,
            tension: 0.35,
            borderWidth: 2.5,
            pointRadius: 3,
            pointHoverRadius: 5
          },
          {
            label: 'Pedidos por cobrar',
            data: datosCobrablesSemanales,
            borderColor: '#00B2E3',
            backgroundColor: 'transparent',
            borderDash: [4, 4],
            tension: 0.35,
            borderWidth: 2,
            pointRadius: 2.5
          }
        ]
      },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        devicePixelRatio: Math.min(window.devicePixelRatio || 1, 2),
        animation: { duration: animationDuration },
        plugins: {
          legend: {
            position: 'top',
            labels: { boxWidth: 12, font: { size: chartFont(11) } }
          },
          tooltip: {
            callbacks: {
              label: (ctx) => ` ${ctx.dataset.label}: ${formatMoney(ctx.parsed.y)}`
            }
          }
        },
        scales: {
          x: { grid: { display: false }, ticks: { font: { size: chartFont(10) } } },
          y: {
            ticks: {
              font: { size: chartFont(10) },
              callback: (val) => `$${Number(val).toLocaleString('es-MX')}`
            },
            grid: { color: 'rgba(0,0,0,0.04)' }
          }
        }
      }
    });
  }

  // --- Gráfico 2: Barras Cobrado vs Cobrable ---
  if (chartBarrasInstance) {
    chartBarrasInstance.data.labels = labelsSemanas;
    chartBarrasInstance.data.datasets[0].data = datosCobradoSemanales;
    chartBarrasInstance.data.datasets[1].data = datosCobrablesSemanales;
    chartBarrasInstance.update('none');
  } else {
    chartBarrasInstance = new Chart(canvasBarras, {
      type: 'bar',
      data: {
        labels: labelsSemanas,
        datasets: [
          {
            label: 'Cobrado',
            data: datosCobradoSemanales,
            backgroundColor: '#00A859',
            borderRadius: 4
          },
          {
            label: 'Cobrable',
            data: datosCobrablesSemanales,
            backgroundColor: '#002855',
            borderRadius: 4
          }
        ]
      },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        devicePixelRatio: Math.min(window.devicePixelRatio || 1, 2),
        animation: { duration: animationDuration },
        plugins: {
          legend: {
            position: 'top',
            labels: { boxWidth: 10, font: { size: chartFont(10) } }
          },
          tooltip: {
            callbacks: {
              label: (ctx) => ` ${ctx.dataset.label}: ${formatMoney(ctx.parsed.y)}`
            }
          }
        },
        scales: {
          x: { grid: { display: false }, ticks: { font: { size: chartFont(9) } } },
          y: {
            ticks: {
              font: { size: chartFont(9) },
              callback: (val) => `$${Number(val).toLocaleString('es-MX')}`
            },
            grid: { color: 'rgba(0,0,0,0.04)' }
          }
        }
      }
    });
  }

  // --- Gráfico 3: Dona de Cartera (Clientes en deuda vs al corriente vs con saldo a favor) ---
  const groups = groupByCliente(movimientosData);
  const deudoresGroups = groups.filter((g) => g.debe > 0.005);
  const alDiaGroups = groups.filter((g) => Math.abs(g.debe) <= 0.005);
  const favorGroups = groups.filter((g) => g.debe < -0.005);

  const deudoresCount = deudoresGroups.length;
  const alDiaCount = alDiaGroups.length;
  const favorCount = favorGroups.length;

  const deudoresMonto = deudoresGroups.reduce((s, g) => s + g.debe, 0);
  const alDiaMonto = alDiaGroups.reduce((s, g) => s + g.totalCobrable, 0);
  const favorMonto = favorGroups.reduce((s, g) => s + Math.abs(g.debe), 0);

  const donaLabels = ['En deuda', 'Al corriente', 'Saldo a favor'];
  const donaData = [deudoresCount, alDiaCount, favorCount];
  const donaMontos = [deudoresMonto, alDiaMonto, favorMonto];

  const maxDpr = Math.min(window.devicePixelRatio || 1, 2);

  if (chartDonaInstance) {
    chartDonaInstance._donaMontos = donaMontos;
    chartDonaInstance.data.datasets[0].data = donaData;
    chartDonaInstance.update('none');
  } else {
    chartDonaInstance = new Chart(canvasDona, {
      type: 'doughnut',
      data: {
        labels: donaLabels,
        datasets: [
          {
            data: donaData,
            backgroundColor: ['#DC2626', '#00B2E3', '#00A859'],
            borderWidth: 2,
            hoverOffset: 4
          }
        ]
      },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        devicePixelRatio: maxDpr,
        animation: { duration: animationDuration },
        plugins: {
          legend: {
            position: 'bottom',
            labels: { boxWidth: 10, font: { size: chartFont(10) } }
          },
          tooltip: {
            callbacks: {
              label: (ctx) => {
                const count = ctx.parsed || 0;
                const idx = ctx.dataIndex;
                const montos = ctx.chart?._donaMontos || [];
                const monto = montos[idx] || 0;
                return ` ${ctx.label}: ${count} cliente${count !== 1 ? 's' : ''} (${formatMoney(monto)})`;
              }
            }
          }
        },
        cutout: '68%'
      }
    });
    chartDonaInstance._donaMontos = donaMontos;
  }
}

function renderDashboard() {
  const container = document.getElementById('dashboard-clientes');
  if (!container) return;

  const groups = groupByCliente(movimientosData);
  const numDeudores = groups.filter((g) => g.debe > 0.005).length;
  const totalDeudores = groups.filter((g) => g.debe > 0.005).reduce((sum, g) => sum + g.debe, 0);
  const numAlDia = groups.filter((g) => g.debe <= 0.005).length;
  const totalAlDia = groups.filter((g) => g.debe <= 0.005).reduce((s, g) => s + Math.abs(g.debe), 0);
  const balanceGeneral = groups.reduce((sum, g) => sum + g.debe, 0);

  container.innerHTML = `
    <div class="rounded-xl p-3 text-center" style="background: linear-gradient(135deg, #FEE2E2, #FECACA); border-left: 4px solid #DC2626;">
      <p class="text-[0.75rem] font-bold uppercase tracking-wide truncate" style="color: #991B1B;">Deudores</p>
      <p class="text-xl font-bold" style="color: #991B1B;">${numDeudores}</p>
      <p class="text-[0.75rem] font-semibold" style="color: #DC2626;">${formatMoney(totalDeudores)}</p>
    </div>
    <div class="rounded-xl p-3 text-center" style="background: linear-gradient(135deg, #D1FAE5, #A7F3D0); border-left: 4px solid #00A859;">
      <p class="text-[0.75rem] font-bold uppercase tracking-wide truncate" style="color: #004d26;">Al día</p>
      <p class="text-xl font-bold" style="color: #004d26;">${numAlDia}</p>
      <p class="text-[0.75rem] font-semibold" style="color: #00A859;">${formatMoney(totalAlDia)}</p>
    </div>
    <div class="rounded-xl p-3 text-center" style="background: linear-gradient(135deg, #E0F7FB, #B3E5FC); border-left: 4px solid #00B2E3;">
      <p class="text-[0.75rem] font-bold uppercase tracking-wide truncate" style="color: #00667A;">Balance</p>
      <p class="text-xl font-bold" style="color: #00667A;">${groups.length}</p>
      <p class="text-[0.75rem] font-semibold" style="color: ${balanceGeneral >= 0 ? '#00A859' : '#DC2626'};">${formatMoney(Math.abs(balanceGeneral))}</p>
    </div>
  `;
}

// ============================================
// Gamificación y Métricas de Cobranza (Fase 4)
// ============================================
const STORAGE_KEY_META_SEMANAL = 'bm_meta_semanal_v1';
const STORAGE_KEY_DEUDA_REF = 'bm_deuda_ref_v1';

// Devuelve la mediana de cobranza (pagos) de las últimas 4 semanas cerradas
function getSuggestedMetaSemanal() {
  const { inicio: currInicio } = getWeekRange();
  const cobros4Semanas = [];

  for (let i = 1; i <= 4; i++) {
    const wStart = new Date(currInicio);
    wStart.setDate(currInicio.getDate() - i * 7);
    const wEnd = new Date(wStart);
    wEnd.setDate(wStart.getDate() + 6);
    wEnd.setHours(23, 59, 59, 999);
    const wRange = { inicio: wStart, fin: wEnd };

    let totalPagos = 0;
    movimientosData.forEach((m) => {
      if (m.tipo === 'pago' && isSameWeek(getMovimientoFecha(m), wRange)) {
        totalPagos += Number(m.monto) || 0;
      }
    });
    cobros4Semanas.push(totalPagos);
  }

  cobros4Semanas.sort((a, b) => a - b);
  const mid = Math.floor(cobros4Semanas.length / 2);
  const mediana = cobros4Semanas.length % 2 === 0
    ? (cobros4Semanas[mid - 1] + cobros4Semanas[mid]) / 2
    : cobros4Semanas[mid];

  return Math.max(1000, Math.round(mediana / 100) * 100);
}

function getStoredMetaSemanal() {
  const raw = localStorage.getItem(STORAGE_KEY_META_SEMANAL);
  const val = parseFloat(raw);
  if (!Number.isNaN(val) && val > 0) return val;
  return getSuggestedMetaSemanal();
}

function setStoredMetaSemanal(monto) {
  if (monto > 0) {
    localStorage.setItem(STORAGE_KEY_META_SEMANAL, String(monto));
  }
}

// Devuelve una sugerencia de umbral de deuda alta para el ranking de morosos
// Exige muestra mínima (n >= 10), usa interpolación lineal de percentil y evita degenerar al máximo
function getSuggestedDeudaAltaRef() {
  const allGroups = groupByCliente(movimientosData);
  const saldosDeudores = allGroups.filter((g) => g.debe > 0.005).map((g) => g.debe).sort((a, b) => a - b);
  const n = saldosDeudores.length;
  if (n === 0) return 5000;

  // Si hay pocos deudores (< 10), usar un default o factor de mediana seguro
  if (n < 10) {
    const mid = Math.floor(n / 2);
    const mediana = n % 2 === 0 ? (saldosDeudores[mid - 1] + saldosDeudores[mid]) / 2 : saldosDeudores[mid];
    const sugerida = Math.max(3000, Math.round((mediana * 2.5) / 100) * 100);
    return Math.max(1000, sugerida);
  }

  // Interpolación lineal de percentil 90 (método estándar NIST / R-7 / NumPy)
  const p = 0.9;
  const pos = (n - 1) * p;
  const base = Math.floor(pos);
  const rest = pos - base;
  const p90 = (saldosDeudores[base + 1] !== undefined)
    ? saldosDeudores[base] + rest * (saldosDeudores[base + 1] - saldosDeudores[base])
    : saldosDeudores[base];

  // Acotar para que no sea estrictamente igual al saldo máximo cuando n es moderado
  const maxSaldo = saldosDeudores[n - 1];
  const valorAcotado = Math.min(p90, maxSaldo * 0.95);

  return Math.max(1000, Math.round(valorAcotado / 100) * 100);
}

function getStoredDeudaAltaRef() {
  const raw = localStorage.getItem(STORAGE_KEY_DEUDA_REF);
  const val = parseFloat(raw);
  if (!Number.isNaN(val) && val > 0) return val;
  return getSuggestedDeudaAltaRef();
}

function setStoredDeudaAltaRef(monto) {
  if (monto > 0) {
    localStorage.setItem(STORAGE_KEY_DEUDA_REF, String(monto));
  }
}

// Función unificada para determinar si una semana cumplió la meta de cobranza (Defecto 3)
function semanaCumplioMeta(wRange, meta) {
  let cobrado = 0;
  movimientosData.forEach((m) => {
    if (m.tipo === 'pago' && isSameWeek(getMovimientoFecha(m), wRange)) {
      cobrado += Number(m.monto) || 0;
    }
  });
  return cobrado >= meta;
}

// Calcula el score de cobranza (0-100) en ventana móvil de 28 días
function calculateScoreCobranza() {
  const now = new Date();
  const ventanaInicio = new Date(now);
  ventanaInicio.setDate(now.getDate() - 28);
  ventanaInicio.setHours(0, 0, 0, 0);

  const allGroups = groupByCliente(movimientosData);

  // 1. Tasa de cobranza T (40 pts)
  // Pagos aplicados en los últimos 28 días vs Deuda exigible en los últimos 28 días
  let pagos28 = 0;
  let cobrables28 = 0;

  movimientosData.forEach((m) => {
    const d = parseLocalDate(getMovimientoFecha(m));
    if (d && d >= ventanaInicio && d <= now) {
      const monto = Number(m.monto) || 0;
      if (m.tipo === 'pago') {
        pagos28 += monto;
      } else if (m.tipo === 'pedido' && m.estado !== 'pagado') {
        cobrables28 += monto;
      }
    }
  });

  // Saldo abierto antes de la ventana calculado POR CLIENTE sin netear saldos entre clientes distintos (Defecto 4)
  const saldoPrevioPorCliente = new Map();
  movimientosData.forEach((m) => {
    const d = parseLocalDate(getMovimientoFecha(m));
    if (d && d < ventanaInicio) {
      const cKey = normalizeClienteKey(m.cliente);
      if (!cKey) return;
      const prev = saldoPrevioPorCliente.get(cKey) || 0;
      const monto = Number(m.monto) || 0;
      if (m.tipo === 'pedido' && m.estado !== 'pagado') {
        saldoPrevioPorCliente.set(cKey, prev + monto);
      } else if (m.tipo === 'pago') {
        saldoPrevioPorCliente.set(cKey, prev - monto);
      }
    }
  });

  let totalCarteraAbiertaPrevia = 0;
  saldoPrevioPorCliente.forEach((saldo) => {
    if (saldo > 0.005) {
      totalCarteraAbiertaPrevia += saldo;
    }
  });

  const deudaExigible28 = totalCarteraAbiertaPrevia + cobrables28;
  let T_ratio = 1;
  if (deudaExigible28 > 0) {
    T_ratio = Math.min(1, Math.max(0, pagos28 / deudaExigible28));
  } else {
    const hayDeudaGlobal = allGroups.some((g) => g.debe > 0.005);
    T_ratio = hayDeudaGlobal ? 0.5 : 1;
  }
  const ptsT = Math.round(40 * T_ratio);

  // 2. Velocidad de cierre de ciclos V (25 pts)
  let sumaVelocidadPonderada = 0;
  let totalMontoCiclosCerrados = 0;

  allGroups.forEach((group) => {
    const sortedMovs = group.movimientos.slice().reverse();
    let balance = 0;
    let cycleStartTs = null;
    let cycleMonto = 0;

    sortedMovs.forEach((m) => {
      const mDate = parseLocalDate(getMovimientoFecha(m));
      const mTs = mDate ? mDate.getTime() : 0;
      const monto = Number(m.monto) || 0;

      if (m.tipo === 'pedido' && m.estado !== 'pagado') {
        if (balance <= 0.005) {
          cycleStartTs = mTs;
          cycleMonto = 0;
        }
        balance += monto;
        cycleMonto += monto;
      } else if (m.tipo === 'pago') {
        balance -= monto;
        if (balance <= 0.005 && cycleStartTs && mDate && mDate >= ventanaInicio) {
          const diasParaCerrar = Math.max(0, (mTs - cycleStartTs) / (1000 * 60 * 60 * 24));
          const scoreCiclo = Math.max(0, 1 - diasParaCerrar / 28);
          sumaVelocidadPonderada += scoreCiclo * cycleMonto;
          totalMontoCiclosCerrados += cycleMonto;
          cycleStartTs = null;
          cycleMonto = 0;
        }
      }
    });
  });

  const V_ratio = totalMontoCiclosCerrados > 0
    ? (sumaVelocidadPonderada / totalMontoCiclosCerrados)
    : 0.5;
  const ptsV = Math.round(25 * V_ratio);

  // 3. Antigüedad sana de cartera abierta A (20 pts)
  let sumaDiasPonderada = 0;
  let totalDeudaAbierta = 0;
  let peorMorosoAntiguo = null;
  let maxDiasMora = 0;

  allGroups.forEach((group) => {
    if (group.debe > 0.005) {
      const cicloActual = getMovimientosCicloActual(group.cliente);
      const primerPedido = cicloActual.find((m) => m.tipo === 'pedido' && m.estado !== 'pagado');
      const fechaPrimer = primerPedido ? parseLocalDate(getMovimientoFecha(primerPedido)) : null;
      const dias = fechaPrimer ? Math.max(0, Math.floor((now - fechaPrimer) / (1000 * 60 * 60 * 24))) : 0;
      sumaDiasPonderada += dias * group.debe;
      totalDeudaAbierta += group.debe;

      if (dias > maxDiasMora) {
        maxDiasMora = dias;
        peorMorosoAntiguo = { cliente: group.cliente, dias, debe: group.debe };
      }
    }
  });

  let A_ratio = 1;
  if (totalDeudaAbierta > 0) {
    const promedioPonderadoDias = sumaDiasPonderada / totalDeudaAbierta;
    // Techo más amplio de 60 días (2 meses) para mantener diferenciación y no saturar inmediatamente en 0
    A_ratio = Math.max(0, 1 - Math.min(1, promedioPonderadoDias / 60));
  }
  const ptsA = Math.round(20 * A_ratio);

  // 4. Racha y cumplimiento de metas R (15 pts) - Evalúa las 4 semanas anteriores cerradas (Defecto 3)
  const meta = getStoredMetaSemanal();
  const { inicio: currInicio } = getWeekRange();

  let semanasCumplidas = 0;
  for (let i = 1; i <= 4; i++) {
    const wStart = new Date(currInicio);
    wStart.setDate(currInicio.getDate() - i * 7);
    const wEnd = new Date(wStart);
    wEnd.setDate(wStart.getDate() + 6);
    wEnd.setHours(23, 59, 59, 999);
    const wRange = { inicio: wStart, fin: wEnd };

    if (semanaCumplioMeta(wRange, meta)) {
      semanasCumplidas++;
    }
  }
  const R_ratio = Math.min(1, semanasCumplidas / 4);
  const ptsR = Math.round(15 * R_ratio);

  // Score final sumado y acotado 0-100
  const scoreTotal = Math.min(100, Math.max(0, ptsT + ptsV + ptsA + ptsR));

  // Determinar Nivel
  let nivelLabel = 'En arranque';
  let nivelColor = '#DC2626';
  let nivelBg = '#FEE2E2';

  if (scoreTotal >= 80) {
    nivelLabel = 'Imparable';
    nivelColor = '#00A859';
    nivelBg = '#D1FAE5';
  } else if (scoreTotal >= 60) {
    nivelLabel = 'Cobrador fuerte';
    nivelColor = '#00B2E3';
    nivelBg = '#E0F7FB';
  } else if (scoreTotal >= 40) {
    nivelLabel = 'Constante';
    nivelColor = '#D97706';
    nivelBg = '#FEF3C7';
  }

  // Siguiente línea de acción derivada del componente más débil en texto plano sin entidades HTML (Defecto 7 / Menor)
  let lineaAccion = '';
  const metaActual = getStoredMetaSemanal();
  const currentWeek = getWeekRange();
  let cobradoEstaSemana = 0;
  movimientosData.forEach((m) => {
    if (m.tipo === 'pago' && isSameWeek(getMovimientoFecha(m), currentWeek)) {
      cobradoEstaSemana += Number(m.monto) || 0;
    }
  });
  const faltaParaMeta = Math.max(0, metaActual - cobradoEstaSemana);

  if (faltaParaMeta > 0 && (ptsT < 28 || ptsR < 10)) {
    lineaAccion = `Cobra ${formatMoney(faltaParaMeta)} esta semana para alcanzar tu meta y subir puntaje.`;
  } else if (peorMorosoAntiguo && peorMorosoAntiguo.dias >= 14 && ptsA < 16) {
    lineaAccion = `La deuda de ${peorMorosoAntiguo.cliente} lleva ${peorMorosoAntiguo.dias} días (${formatMoney(peorMorosoAntiguo.debe)}). Es la más antigua.`;
  } else if (ptsV < 15) {
    lineaAccion = `Cierra ciclos pendientes cobrando los saldos de clientes con pedidos abiertos.`;
  } else if (faltaParaMeta === 0) {
    lineaAccion = `¡Meta semanal superada! Mantén el ritmo para extender tu racha.`;
  } else {
    lineaAccion = `Registra tus cobros a tiempo para mantener tu score en nivel ${nivelLabel}.`;
  }

  return {
    scoreTotal,
    ptsT,
    ptsV,
    ptsA,
    ptsR,
    nivelLabel,
    nivelColor,
    nivelBg,
    lineaAccion,
    pagos28,
    deudaExigible28
  };
}

// Calcula la racha activa de semanas consecutivas cerradas cumpliendo la meta (Defecto 3)
function calculateRachaSemanas() {
  const meta = getStoredMetaSemanal();
  const { inicio: currInicio } = getWeekRange();
  let rachaActual = 0;
  let recordHistorico = 0;
  let tempRacha = 0;

  // Analizar hasta 26 semanas cerradas hacia atrás (i=1 a 26)
  const maxSemanas = 26;
  const resultadosPorSemana = [];

  for (let i = 1; i <= maxSemanas; i++) {
    const wStart = new Date(currInicio);
    wStart.setDate(currInicio.getDate() - i * 7);
    const wEnd = new Date(wStart);
    wEnd.setDate(wStart.getDate() + 6);
    wEnd.setHours(23, 59, 59, 999);
    const wRange = { inicio: wStart, fin: wEnd };

    const cumplio = semanaCumplioMeta(wRange, meta);
    resultadosPorSemana.push(cumplio);
  }

  // Racha activa consecutiva desde la última semana cerrada
  for (let i = 0; i < resultadosPorSemana.length; i++) {
    if (resultadosPorSemana[i]) {
      rachaActual++;
    } else {
      break;
    }
  }

  // Récord histórico en la serie de semanas cerradas
  resultadosPorSemana.slice().reverse().forEach((cumplio) => {
    if (cumplio) {
      tempRacha++;
      if (tempRacha > recordHistorico) recordHistorico = tempRacha;
    } else {
      tempRacha = 0;
    }
  });

  if (rachaActual > recordHistorico) recordHistorico = rachaActual;

  return { rachaActual, recordHistorico };
}

// Calcula el ranking de clientes morosos anclado a referencia configurable (Defecto 7 / Claude Corrección 3)
function calculateRankingMorosos() {
  const now = new Date();
  const allGroups = groupByCliente(movimientosData);
  const deudores = allGroups.filter((g) => g.debe > 0.005);
  const deudaAltaRef = getStoredDeudaAltaRef();

  const ranking = deudores.map((g) => {
    const cicloActual = getMovimientosCicloActual(g.cliente);
    const primerPedido = cicloActual.find((m) => m.tipo === 'pedido' && m.estado !== 'pagado');
    const ultimoPago = g.movimientos.find((m) => m.tipo === 'pago');

    const fechaPrimerPedido = primerPedido ? parseLocalDate(getMovimientoFecha(primerPedido)) : null;
    const fechaUltimoPago = ultimoPago ? parseLocalDate(getMovimientoFecha(ultimoPago)) : null;

    const diasDeuda = fechaPrimerPedido ? Math.max(0, Math.floor((now - fechaPrimerPedido) / (1000 * 60 * 60 * 24))) : 0;
    const diasSinPago = fechaUltimoPago ? Math.max(0, Math.floor((now - fechaUltimoPago) / (1000 * 60 * 60 * 24))) : Math.max(diasDeuda, 28);

    // Fórmula anclada con deudaAltaRef configurable
    const componenteSaldo = 50 * Math.min(1, Math.max(0, g.debe / deudaAltaRef));
    const componenteDiasDeuda = 35 * Math.min(1, diasDeuda / 42);
    const componenteDiasSinPago = 15 * Math.min(1, diasSinPago / 28);

    const prioridad = Math.round(componenteSaldo + componenteDiasDeuda + componenteDiasSinPago);

    return {
      cliente: g.cliente,
      debe: g.debe,
      diasDeuda,
      diasSinPago,
      prioridad,
      ultimoPagoFecha: ultimoPago ? getMovimientoFecha(ultimoPago) : null
    };
  });

  return ranking.sort((a, b) => b.prioridad - a.prioridad);
}

function renderGamificacion() {
  // 1. Render Score
  const scoreData = calculateScoreCobranza();
  const scoreNumeroEl = document.getElementById('score-numero');
  const scoreBadgeEl = document.getElementById('score-nivel-badge');
  const scoreTasaEl = document.getElementById('score-tasa');
  const scoreVelEl = document.getElementById('score-velocidad');
  const scoreAntEl = document.getElementById('score-antiguedad');
  const scoreRachaEl = document.getElementById('score-racha');
  const scoreAccionTextoEl = document.getElementById('score-accion-texto');

  if (scoreNumeroEl) scoreNumeroEl.textContent = scoreData.scoreTotal;
  if (scoreBadgeEl) {
    scoreBadgeEl.textContent = scoreData.nivelLabel;
    scoreBadgeEl.style.color = scoreData.nivelColor;
    scoreBadgeEl.style.background = scoreData.nivelBg;
  }
  if (scoreTasaEl) scoreTasaEl.textContent = `${scoreData.ptsT}/40`;
  if (scoreVelEl) scoreVelEl.textContent = `${scoreData.ptsV}/25`;
  if (scoreAntEl) scoreAntEl.textContent = `${scoreData.ptsA}/20`;
  if (scoreRachaEl) scoreRachaEl.textContent = `${scoreData.ptsR}/15`;
  if (scoreAccionTextoEl) scoreAccionTextoEl.textContent = scoreData.lineaAccion;

  // 2. Render Meta Semanal
  const metaMonto = getStoredMetaSemanal();
  const currentWeek = getWeekRange();
  let cobradoSemanaActual = 0;
  movimientosData.forEach((m) => {
    if (m.tipo === 'pago' && isSameWeek(getMovimientoFecha(m), currentWeek)) {
      cobradoSemanaActual += Number(m.monto) || 0;
    }
  });

  const porcentajeMeta = Math.min(100, Math.round((cobradoSemanaActual / (metaMonto || 1)) * 100));
  const metaProgresoTextoEl = document.getElementById('meta-progreso-texto');
  const metaPorcentajeTextoEl = document.getElementById('meta-porcentaje-texto');
  const metaProgresoBarraEl = document.getElementById('meta-progreso-barra');
  const metaSubtextoEl = document.getElementById('meta-subtexto');

  if (metaProgresoTextoEl) {
    metaProgresoTextoEl.textContent = `${formatMoney(cobradoSemanaActual)} / ${formatMoney(metaMonto)}`;
  }
  if (metaPorcentajeTextoEl) {
    metaPorcentajeTextoEl.textContent = `${porcentajeMeta}%`;
    metaPorcentajeTextoEl.style.color = porcentajeMeta >= 100 ? '#00A859' : '#00B2E3';
  }
  if (metaProgresoBarraEl) {
    metaProgresoBarraEl.style.width = `${porcentajeMeta}%`;
    if (porcentajeMeta >= 100) {
      metaProgresoBarraEl.style.background = 'linear-gradient(90deg, #00A859, #059669)';
    } else {
      metaProgresoBarraEl.style.background = 'linear-gradient(90deg, #00B2E3, #00A859)';
    }
  }
  if (metaSubtextoEl) {
    const falta = Math.max(0, metaMonto - cobradoSemanaActual);
    metaSubtextoEl.textContent = falta > 0
      ? `Faltan ${formatMoney(falta)} para cumplir el objetivo`
      : '¡Objetivo semanal cumplido!';
  }

  // 3. Render Racha (Semanas cerradas + estado de la semana en progreso)
  const { rachaActual, recordHistorico } = calculateRachaSemanas();
  const rachaNumeroEl = document.getElementById('racha-numero');
  const rachaTituloEl = document.getElementById('racha-titulo');
  const rachaDetalleEl = document.getElementById('racha-detalle');
  const rachaRecordEl = document.getElementById('racha-record-label');

  if (rachaNumeroEl) rachaNumeroEl.textContent = rachaActual;
  if (rachaTituloEl) {
    rachaTituloEl.textContent = `${rachaActual} semana${rachaActual !== 1 ? 's' : ''} cerrada${rachaActual !== 1 ? 's' : ''}`;
  }
  if (rachaDetalleEl) {
    const cumplioActual = cobradoSemanaActual >= metaMonto;
    rachaDetalleEl.textContent = cumplioActual
      ? '¡Semana en curso cumplida!'
      : `Semana en curso: ${porcentajeMeta}% completado`;
  }
  if (rachaRecordEl) {
    rachaRecordEl.textContent = `Récord: ${recordHistorico} sem`;
  }

  // 4. Render Ranking de Morosos Priorizado
  renderRankingMorosos();
}

function renderRankingMorosos() {
  const container = document.getElementById('ranking-morosos-lista');
  if (!container) return;

  const ranking = calculateRankingMorosos();

  if (ranking.length === 0) {
    container.innerHTML = `
      <div class="py-4 text-center">
        <span class="material-symbols-outlined text-3xl text-[#00A859] mb-1">check_circle</span>
        <p class="text-xs font-semibold text-on-surface">¡Excelente! No hay clientes con saldo deudor.</p>
      </div>
    `;
    return;
  }

  // Mostrar top 5 más prioritarios
  const topMorosos = ranking.slice(0, 5);

  container.innerHTML = topMorosos
    .map((item, idx) => {
      const clienteEscaped = escapeHtml(item.cliente);
      const prioridadColor = item.prioridad >= 70 ? '#DC2626' : item.prioridad >= 40 ? '#EA580C' : '#00667A';
      const prioridadBg = item.prioridad >= 70 ? '#FEE2E2' : item.prioridad >= 40 ? '#FFEDD5' : '#E0F7FB';

      return `
        <div class="py-2.5 flex items-center justify-between gap-3">
          <div class="flex items-center gap-2.5 min-w-0">
            <span class="w-5 h-5 rounded-full flex items-center justify-center text-[0.75rem] font-black shrink-0" style="background: ${prioridadBg}; color: ${prioridadColor};">
              ${idx + 1}
            </span>
            <div class="min-w-0">
              <p class="text-[0.8125rem] font-bold text-on-surface break-words leading-tight">${clienteEscaped}</p>
              <div class="flex items-center gap-2 text-[0.75rem] text-outline truncate">
                <span>${item.diasDeuda} días en mora</span>
                <span>\u00B7</span>
                <span class="font-bold text-[#DC2626]">${formatMoney(item.debe)}</span>
              </div>
            </div>
          </div>
          <div class="flex items-center gap-1.5 shrink-0">
            <span class="text-[0.75rem] font-bold px-1.5 py-0.5 rounded" style="background: ${prioridadBg}; color: ${prioridadColor};" title="Índice de prioridad 0-100">
              P${item.prioridad}
            </span>
            <button type="button" class="btn-compartir-cliente p-1.5 rounded-full hover:bg-surface-container-high transition-colors active:scale-90" data-cliente="${clienteEscaped}" title="Compartir cobro por WhatsApp">
              <span class="material-symbols-outlined text-[1rem]" style="color: #00A859;">share</span>
            </button>
          </div>
        </div>
      `;
    })
    .join('');
}

function updatePedidoFechaInfo() {
  const textEl = document.getElementById('pedido-fecha-text');
  if (!textEl) return;
  const hoy = new Date();
  const texto = hoy.toLocaleDateString('es-MX', {
    weekday: 'long',
    day: 'numeric',
    month: 'long',
  });
  textEl.textContent = `Se registrará para: ${texto}`;
}

function setModoFormulario(modo) {
  modoFormulario = modo;
  const formPedido = document.getElementById('form-pedido');
  const formPago = document.getElementById('form-pago');
  const btnPedido = document.getElementById('btn-modo-pedido');
  const btnPago = document.getElementById('btn-modo-pago');

  const activeClass =
    'flex-1 h-11 rounded-full font-button text-button flex items-center justify-center gap-sm transition-all btn-gradient text-white';
  const inactiveClass =
    'flex-1 h-11 rounded-full font-button text-button bg-surface-container-high text-on-surface-variant flex items-center justify-center gap-sm transition-all hover:bg-surface-container';

  if (modo === 'pedido') {
    formPedido?.classList.remove('hidden');
    formPago?.classList.add('hidden');
    if (btnPedido) btnPedido.className = activeClass;
    if (btnPago) btnPago.className = inactiveClass;
    updatePedidoFechaInfo();
  } else {
    formPedido?.classList.add('hidden');
    formPago?.classList.remove('hidden');
    if (btnPedido) btnPedido.className = inactiveClass;
    if (btnPago) btnPago.className = activeClass;
    autofillPagoFechaHora();
  }
}

// ============================================
// Autocompletado de clientes
// ============================================
function removeAccents(str) {
  return String(str)
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '');
}

function normalizeClienteKey(name) {
  return removeAccents(name.trim().toLowerCase()).replace(/\s+/g, ' ');
}

// ============================================
// Cache y memoización de clientes y grupos
// ============================================
let cachedUniqueClientes = null;
let cachedCanonicalMap = new Map();
let cachedGlobalGroupMap = null;
let cachedGlobalGroupsArray = null;
let cachedCiclosMap = new Map();

function invalidateClientesCache() {
  cachedUniqueClientes = null;
  cachedCanonicalMap.clear();
  cachedGlobalGroupMap = null;
  cachedGlobalGroupsArray = null;
  cachedCiclosMap.clear();
}

function normalizeClienteNombre(name) {
  return name
    .trim()
    .replace(/\s+/g, ' ')
    .split(' ')
    .filter(Boolean)
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1).toLowerCase())
    .join(' ');
}

function getUniqueClientes() {
  if (cachedUniqueClientes) return cachedUniqueClientes;
  cachedUniqueClientes = [...new Set(movimientosData.map((m) => (m.cliente ? m.cliente.trim() : '')).filter(Boolean))].sort((a, b) =>
    a.localeCompare(b, 'es')
  );
  return cachedUniqueClientes;
}

function getCanonicalClienteNombre(nombre) {
  const key = normalizeClienteKey(nombre);
  if (!key) return normalizeClienteNombre(nombre);
  if (cachedCanonicalMap.has(key)) return cachedCanonicalMap.get(key);

  const match = getUniqueClientes().find((c) => normalizeClienteKey(c) === key);
  const canonical = match || normalizeClienteNombre(nombre);
  cachedCanonicalMap.set(key, canonical);
  return canonical;
}

function findSimilarClientes(nombre, maxResults = 3) {
  const key = normalizeClienteKey(nombre);
  if (!key || key.length < 2) return [];

  return getUniqueClientes()
    .filter((c) => {
      const ck = normalizeClienteKey(c);
      if (ck === key) return false;
      return ck.includes(key) || key.includes(ck);
    })
    .slice(0, maxResults);
}

async function resolveClienteNombre(rawNombre, inputId) {
  const normalized = normalizeClienteNombre(rawNombre);
  const canonical = getCanonicalClienteNombre(normalized);

  if (findClienteGroup(canonical)) {
    return canonical;
  }

  const similares = findSimilarClientes(normalized);
  if (similares.length === 0) {
    return canonical;
  }

  const lista = similares.map((s) => `• ${s}`).join('\n');
  const usarExistente = confirm(
    `No encontramos "${canonical}" exactamente.\n\n¿Quiso decir uno de estos clientes?\n${lista}\n\nAceptar = usar "${similares[0]}"\nCancelar = crear "${canonical}" como cliente nuevo`
  );

  if (usarExistente) {
    const resolved = similares[0];
    const input = document.getElementById(inputId);
    if (input) input.value = resolved;
    return resolved;
  }

  return canonical;
}

function refreshClienteDatalist() {
  const datalist = document.getElementById('lista-clientes');
  if (!datalist) return;
  datalist.innerHTML = getUniqueClientes()
    .map((c) => `<option value="${escapeHtml(c)}"></option>`)
    .join('');
}

function findClienteGroup(nombre) {
  const key = normalizeClienteKey(nombre);
  if (!key) return null;
  return groupByCliente(movimientosData).find((g) => normalizeClienteKey(g.cliente) === key);
}

function getClienteSaldo(nombre) {
  const group = findClienteGroup(nombre);
  if (!group) return null;
  return {
    debe: group.debe,
    totalVentas: group.totalVentas,
    totalCobrable: group.totalCobrable,
    totalPedido: group.totalVentas,
    totalPagado: group.totalPagado,
  };
}

function renderSugerenciasClientes(inputId, sugerenciasId, similares) {
  const container = document.getElementById(sugerenciasId);
  if (!container) return;

  if (!similares.length) {
    container.className = 'hidden';
    container.innerHTML = '';
    return;
  }

  container.className = 'flex flex-wrap';
  container.innerHTML = similares
    .map(
      (nombre) => `
        <button type="button" class="chip-sugerencia-cliente" data-input-id="${inputId}" data-nombre="${escapeHtml(nombre)}">
          ${escapeHtml(nombre)}
        </button>
      `
    )
    .join('');
}

function updateClienteSaldoHint(inputId, hintId, sugerenciasId) {
  const input = document.getElementById(inputId);
  const hint = document.getElementById(hintId);
  if (!input || !hint) return;

  const saldo = getClienteSaldo(input.value);
  if (saldo) {
    hint.classList.remove('hidden');
    renderSugerenciasClientes(inputId, sugerenciasId, []);
    if (saldo.debe > 0) {
      hint.className = 'font-label-md text-label-md mt-xs text-error';
      hint.textContent = `Cliente existente — Debe: ${formatMoney(saldo.debe)}`;
    } else if (saldo.debe < 0) {
      hint.className = 'font-label-md text-label-md mt-xs text-green-700';
      hint.textContent = `Cliente existente — Saldo a favor: ${formatMoney(Math.abs(saldo.debe))}`;
    } else {
      hint.className = 'font-label-md text-label-md mt-xs text-outline';
      hint.textContent = 'Cliente existente — Al corriente';
    }
    return;
  }

  const similares = findSimilarClientes(input.value);
  if (similares.length) {
    hint.classList.remove('hidden');
    hint.className = 'font-label-md text-label-md mt-xs';
    hint.style.color = '#00667A';
    hint.textContent = '¿Quiso decir uno de estos clientes?';
    renderSugerenciasClientes(inputId, sugerenciasId, similares);
    return;
  }

  hint.classList.add('hidden');
  hint.textContent = '';
  renderSugerenciasClientes(inputId, sugerenciasId, []);
}

function setupClienteAutocomplete() {
  const pairs = [
    ['pedido-cliente', 'hint-pedido-cliente', 'sugerencias-pedido-cliente'],
    ['pago-cliente', 'hint-pago-cliente', 'sugerencias-pago-cliente'],
  ];

  pairs.forEach(([inputId, hintId, sugerenciasId]) => {
    const input = document.getElementById(inputId);
    const refresh = () => updateClienteSaldoHint(inputId, hintId, sugerenciasId);
    input?.addEventListener('input', refresh);
    input?.addEventListener('change', refresh);
  });

  document.addEventListener('click', (event) => {
    const chip = event.target.closest('.chip-sugerencia-cliente');
    if (!chip) return;

    const input = document.getElementById(chip.dataset.inputId);
    if (input) {
      input.value = chip.dataset.nombre;
      input.dispatchEvent(new Event('change'));
    }
  });
}

// ============================================
// Renombrar cliente (masivo)
// ============================================
function openRenameClienteGrupo(clienteNombre) {
  const canonical = getCanonicalClienteNombre(clienteNombre);
  const affected = movimientosData.filter(
    (m) => normalizeClienteKey(m.cliente) === normalizeClienteKey(canonical)
  );
  if (affected.length === 0) return;

  const bodyHtml = `
    <div class="space-y-4">
      <div>
        <label class="block text-xs font-bold text-on-surface-variant mb-1.5 uppercase tracking-wider">Nombre actual</label>
        <input class="form-input w-full rounded-xl bg-surface-container-low px-4 py-3 text-[0.9375rem] text-on-surface" value="${escapeHtml(canonical)}" readonly type="text">
      </div>
      <div>
        <label class="block text-xs font-bold text-on-surface-variant mb-1.5 uppercase tracking-wider">Nuevo nombre</label>
        <input class="form-input w-full rounded-xl bg-white px-4 py-3 text-[0.9375rem] text-on-surface focus:outline-none transition-all" id="rename-nuevo-nombre" placeholder="Ej. Juan Perez" required type="text" autocomplete="off">
      </div>
      <div id="rename-aviso" class="px-3 py-2 rounded-xl text-[0.75rem] font-semibold" style="background: #FEF3C7; color: #92400E;">
        Se actualizaran <strong>${affected.length}</strong> movimientos.
      </div>
    </div>
  `;

  openModal('Renombrar: ' + canonical, bodyHtml, async () => {
    const nuevoNombre = document.getElementById('rename-nuevo-nombre')?.value.trim();
    if (!nuevoNombre) {
      alert('Escribe un nuevo nombre.');
      return;
    }

    const nuevoNormalizado = normalizeClienteNombre(nuevoNombre);
    if (normalizeClienteKey(nuevoNormalizado) === normalizeClienteKey(canonical)) {
      closeModal();
      return;
    }

    const existe = getUniqueClientes().find(
      (c) => normalizeClienteKey(c) === normalizeClienteKey(nuevoNormalizado)
    );

    let targetName = nuevoNormalizado;
    if (existe) {
      targetName = getCanonicalClienteNombre(existe);
      const confirmar = confirm(
        existe + ' ya existe.\n\n' +
        'Los ' + affected.length + ' movimientos de ' + canonical + ' se fusionaran con ' + targetName + '.\n\n' +
        'Esto NO se puede deshacer.'
      );
      if (!confirmar) return;
    }

    const btn = document.getElementById('modal-editar-guardar');
    try {
      setButtonLoading(btn, true);
      const { error } = await getSupabase()
        .from('movimientos')
        .update({ cliente: targetName })
        .eq('cliente', canonical);

      if (error) throw error;

      closeModal();
      await fetchMovimientos();
      showSuccessToast('Cliente renombrado a "' + targetName + '".');
    } catch (err) {
      console.error(err);
      alert(formatFriendlyError(err, 'Error al renombrar el cliente.'));
    } finally {
      setButtonLoading(btn, false);
    }
  });
}

// ============================================
// Modal de edición
// ============================================
function openModal(title, bodyHtml, onSave, saveLabel = 'Guardar cambios') {
  const modal = document.getElementById('modal-editar');
  document.getElementById('modal-editar-title').textContent = title;
  const saveBtn = document.getElementById('modal-editar-guardar');
  if (saveBtn) saveBtn.textContent = saveLabel;
  document.getElementById('modal-editar-body').innerHTML = bodyHtml;
  modalSaveHandler = onSave;
  modal?.classList.remove('hidden');
  document.body.style.overflow = 'hidden';
}

function closeModal() {
  document.getElementById('modal-editar')?.classList.add('hidden');
  document.getElementById('modal-editar-body').innerHTML = '';
  modalSaveHandler = null;
  document.body.style.overflow = '';
  revokePreviewUrls('preview-modal');
}

function initModal() {
  document.getElementById('modal-editar-cerrar')?.addEventListener('click', closeModal);
  document.getElementById('modal-editar-cancelar')?.addEventListener('click', closeModal);
  document.getElementById('modal-editar')?.addEventListener('click', (e) => {
    if (e.target.id === 'modal-editar') closeModal();
  });
  document.getElementById('modal-editar-guardar')?.addEventListener('click', async () => {
    const btn = document.getElementById('modal-editar-guardar');
    if (!modalSaveHandler) return;
    if (btn) setButtonLoading(btn, true);
    try {
      await modalSaveHandler();
    } catch (err) {
      console.error(err);
      alert(formatFriendlyError(err, 'Error al guardar cambios.'));
    } finally {
      if (btn) setButtonLoading(btn, false);
    }
  });
}

function renderExistingPhotosHtml(urls, prefix) {
  if (!urls?.length) return '';
  return `<div class="flex flex-wrap gap-xs mb-sm">${urls
    .map((url, i) =>
      renderFotoThumbHtml({
        url,
        alt: `Foto ${i + 1}`,
        filename: `${prefix || 'foto'}-${i + 1}.jpg`,
        titulo: `Foto ${i + 1}`,
        wrapClass: 'w-16 h-16 rounded-lg shrink-0',
        compact: true,
      })
    )
    .join('')}</div>`;
}

function openEditMovimiento(id) {
  const mov = movimientosData.find((m) => m.id === id);
  if (!mov) return;

  const esPedido = mov.tipo === 'pedido';
  const fotos = Array.isArray(mov.array_urls_fotos) ? mov.array_urls_fotos : [];
  const fechaVal = normalizeDate(mov.fecha || mov.created_at);
  const horaVal = mov.hora ? String(mov.hora).slice(0, 5) : '';

  let fotosSection = '';
  if (esPedido) {
    fotosSection = `
      <div class="mt-md">
        <label class="block font-label-md text-label-md text-on-surface-variant mb-xs">Fotos actuales</label>
        ${fotos.length ? renderExistingPhotosHtml(fotos, 'pedido') : '<p class="text-outline font-label-md text-label-md mb-sm">Sin fotos</p>'}
        <label class="flex items-center gap-sm font-label-md text-label-md text-on-surface-variant mb-sm">
          <input type="checkbox" id="edit-pedido-reemplazar-fotos"> Reemplazar fotos anteriores
        </label>
        <input accept="image/*" class="hidden" id="edit-fotos-pedido" multiple type="file">
        <div class="w-full h-24 border-2 border-dashed border-outline-variant rounded-xl bg-surface-container-low flex flex-col items-center justify-center cursor-pointer hover:bg-surface-container transition-colors" data-default-label="Agregar fotos" id="dropzone-edit-pedido">
          <span class="font-label-md text-label-md text-outline">Agregar fotos</span>
        </div>
        <div class="preview-grid hidden" id="preview-modal"></div>
      </div>
    `;
  } else {
    const fotosComprobantes = mov.url_foto ? [mov.url_foto, ...fotos] : fotos;
    fotosSection = `
      <div class="mt-md">
        <label class="block font-label-md text-label-md text-on-surface-variant mb-xs">Comprobantes actuales</label>
        ${fotosComprobantes.length ? renderExistingPhotosHtml(fotosComprobantes, 'pago') : '<p class="text-outline font-label-md text-label-md mb-sm">Sin comprobante</p>'}
        <label class="flex items-center gap-sm font-label-md text-label-md text-on-surface-variant mb-sm">
          <input type="checkbox" id="edit-pago-reemplazar-fotos"> Reemplazar comprobantes anteriores
        </label>
        <input accept="image/*" class="hidden" id="edit-foto-pago" multiple type="file">
        <div class="w-full h-24 border-2 border-dashed border-outline-variant rounded-xl bg-surface-container-low flex flex-col items-center justify-center cursor-pointer hover:bg-surface-container transition-colors" data-default-label="Agregar comprobantes" id="dropzone-edit-pago">
          <span class="font-label-md text-label-md text-outline">Agregar comprobantes</span>
        </div>
        <div class="preview-grid hidden" id="preview-modal"></div>
      </div>
    `;
  }

  const bodyHtml = `
    <div class="space-y-md">
      <div>
        <label class="block font-label-md text-label-md text-on-surface-variant mb-xs">Cliente</label>
        <input class="form-input w-full rounded-lg border-outline-variant bg-surface-container-low px-md py-sm" type="text" value="${escapeHtml(mov.cliente)}" readonly>
      </div>
      <div>
        <label class="block font-label-md text-label-md text-on-surface-variant mb-xs">Monto ($)</label>
        <input class="form-input w-full rounded-lg border-outline-variant bg-surface px-md py-sm" id="edit-mov-monto" min="0.01" step="0.01" type="number" value="${Number(mov.monto)}">
      </div>
      <div>
        <label class="block font-label-md text-label-md text-on-surface-variant mb-xs">Descripción</label>
        <input class="form-input w-full rounded-lg border-outline-variant bg-surface px-md py-sm" id="edit-mov-descripcion" type="text" value="${escapeHtml(mov.descripcion || '')}">
      </div>
      ${
        !esPedido
          ? `<div class="grid grid-cols-2 gap-md">
              <div>
                <label class="block font-label-md text-label-md text-on-surface-variant mb-xs">Fecha</label>
                <input class="form-input w-full rounded-lg border-outline-variant bg-surface px-md py-sm" id="edit-mov-fecha" type="date" value="${fechaVal}">
              </div>
              <div>
                <label class="block font-label-md text-label-md text-on-surface-variant mb-xs">Hora</label>
                <input class="form-input w-full rounded-lg border-outline-variant bg-surface px-md py-sm" id="edit-mov-hora" type="time" value="${horaVal}">
              </div>
            </div>`
          : ''
      }
      ${fotosSection}
    </div>
  `;

  openModal(`Editar ${esPedido ? 'pedido' : 'pago'}`, bodyHtml, () => saveEditMovimiento(id));

  if (esPedido) {
    setupDropzone('dropzone-edit-pedido', 'edit-fotos-pedido', 'preview-modal', true);
  } else {
    setupDropzone('dropzone-edit-pago', 'edit-foto-pago', 'preview-modal', true);
  }
}

// Alta rápida de pedido/pago desde la tarjeta del cliente (sin subir al formulario)
function openNuevoMovimientoCliente(clienteNombre, tipoInicial = 'pedido') {
  if (!clienteNombre) return;
  const now = new Date();
  const horaVal = `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`;
  const saldo = getClienteSaldo(clienteNombre);
  const saldoHtml = saldo
    ? `<p class="text-[0.75rem] mt-xs" style="color: ${saldo.debe > 0 ? '#DC2626' : '#00A859'};">${saldo.debe > 0 ? 'Debe' : saldo.debe < 0 ? 'Saldo a favor' : 'Al corriente'}: ${formatMoney(Math.abs(saldo.debe))}</p>`
    : '';

  const bodyHtml = `
    <div class="space-y-md">
      <div>
        <label class="block font-label-md text-label-md text-on-surface-variant mb-xs">Cliente</label>
        <input class="form-input w-full rounded-lg border-outline-variant bg-surface-container-low px-md py-sm" type="text" value="${escapeHtml(clienteNombre)}" readonly>
        ${saldoHtml}
      </div>
      <div class="flex gap-sm">
        <button type="button" class="nuevo-mov-tipo flex-1 h-11 rounded-full font-button text-button flex items-center justify-center gap-sm transition-all" data-tipo="pedido">
          <span class="material-symbols-outlined text-[1.25rem]">shopping_cart</span> Pedido
        </button>
        <button type="button" class="nuevo-mov-tipo flex-1 h-11 rounded-full font-button text-button flex items-center justify-center gap-sm transition-all" data-tipo="pago">
          <span class="material-symbols-outlined text-[1.25rem]">payments</span> Pago
        </button>
      </div>
      <div>
        <label class="block font-label-md text-label-md text-on-surface-variant mb-xs">Monto ($)</label>
        <input class="form-input w-full rounded-lg border-outline-variant bg-surface px-md py-sm" id="nuevo-mov-monto" min="0.01" step="0.01" type="number" inputmode="decimal" placeholder="0.00">
      </div>
      <div>
        <label class="block font-label-md text-label-md text-on-surface-variant mb-xs">Descripción (opcional)</label>
        <input class="form-input w-full rounded-lg border-outline-variant bg-surface px-md py-sm" id="nuevo-mov-descripcion" type="text">
      </div>
      <div class="grid grid-cols-2 gap-md hidden" id="nuevo-mov-fecha-hora">
        <div>
          <label class="block font-label-md text-label-md text-on-surface-variant mb-xs">Fecha</label>
          <input class="form-input w-full rounded-lg border-outline-variant bg-surface px-md py-sm" id="nuevo-mov-fecha" type="date" value="${getTodayLocalDateString()}">
        </div>
        <div>
          <label class="block font-label-md text-label-md text-on-surface-variant mb-xs">Hora</label>
          <input class="form-input w-full rounded-lg border-outline-variant bg-surface px-md py-sm" id="nuevo-mov-hora" type="time" value="${horaVal}">
        </div>
      </div>
      <div>
        <input accept="image/*" class="hidden" id="nuevo-mov-fotos" multiple type="file">
        <div class="w-full h-24 border-2 border-dashed border-outline-variant rounded-xl bg-surface-container-low flex flex-col items-center justify-center cursor-pointer hover:bg-surface-container transition-colors" data-default-label="Agregar fotos" id="dropzone-nuevo-mov">
          <span class="material-symbols-outlined text-[1.75rem]" style="color: #66D0F0;">add_a_photo</span>
          <span class="font-label-md text-label-md text-outline">Agregar fotos</span>
        </div>
        <div class="preview-grid hidden" id="preview-modal"></div>
      </div>
    </div>
  `;

  let tipo = tipoInicial === 'pago' ? 'pago' : 'pedido';
  const activeClasses = ['btn-gradient', 'text-white'];
  const inactiveClasses = ['bg-surface-container-high', 'text-on-surface-variant'];
  const applyTipo = () => {
    document.querySelectorAll('.nuevo-mov-tipo').forEach((btn) => {
      const on = btn.dataset.tipo === tipo;
      btn.classList.remove(...(on ? inactiveClasses : activeClasses));
      btn.classList.add(...(on ? activeClasses : inactiveClasses));
    });
    document.getElementById('nuevo-mov-fecha-hora')?.classList.toggle('hidden', tipo !== 'pago');
    const titleEl = document.getElementById('modal-editar-title');
    if (titleEl) titleEl.textContent = tipo === 'pago' ? 'Nuevo pago' : 'Nuevo pedido';
    const saveBtn = document.getElementById('modal-editar-guardar');
    if (saveBtn) saveBtn.textContent = tipo === 'pago' ? 'Guardar pago' : 'Guardar pedido';
  };

  openModal('Nuevo movimiento', bodyHtml, () => saveNuevoMovimientoCliente(clienteNombre, tipo));
  document.querySelectorAll('.nuevo-mov-tipo').forEach((btn) =>
    btn.addEventListener('click', () => {
      tipo = btn.dataset.tipo;
      applyTipo();
    })
  );
  applyTipo();
  setupDropzone('dropzone-nuevo-mov', 'nuevo-mov-fotos', 'preview-modal', true);
}

async function saveNuevoMovimientoCliente(cliente, tipo) {
  const monto = parseFloat(document.getElementById('nuevo-mov-monto')?.value);
  const descripcion = document.getElementById('nuevo-mov-descripcion')?.value.trim();

  if (Number.isNaN(monto) || monto <= 0) {
    alert('Ingrese un monto válido.');
    return;
  }

  const fotosInput = document.getElementById('nuevo-mov-fotos');
  const files = fotosInput?.files?.length ? Array.from(fotosInput.files) : [];

  const payload = {
    cliente,
    tipo,
    monto,
    descripcion: descripcion || null,
    array_urls_fotos: [],
    fecha: getTodayLocalDateString(),
  };
  if (tipo === 'pago') {
    payload.fecha = document.getElementById('nuevo-mov-fecha')?.value || payload.fecha;
    payload.hora = document.getElementById('nuevo-mov-hora')?.value || null;
  }

  const { enCola, motivo } = await guardarRegistro({ table: 'movimientos', payload, files });

  closeModal();
  if (enCola) {
    toastGuardadoEnTelefono(motivo);
    return;
  }
  await fetchMovimientos();
  showSuccessToast(tipo === 'pago' ? 'Pago guardado' : 'Pedido guardado');
}

async function saveEditMovimiento(id) {
  const mov = movimientosData.find((m) => m.id === id);
  if (!mov) return;

  const monto = parseFloat(document.getElementById('edit-mov-monto')?.value);
  const descripcion = document.getElementById('edit-mov-descripcion')?.value.trim();

  if (Number.isNaN(monto) || monto <= 0) {
    alert('Ingrese un monto valido.');
    return;
  }

  const payload = {
    monto,
    descripcion: descripcion || null,
  };

  if (mov.tipo === 'pago') {
    payload.fecha = document.getElementById('edit-mov-fecha')?.value || null;
    payload.hora = document.getElementById('edit-mov-hora')?.value || null;

    let arrayUrlsFotos = Array.isArray(mov.array_urls_fotos) ? [...mov.array_urls_fotos] : [];
    if (mov.url_foto) arrayUrlsFotos = [mov.url_foto, ...arrayUrlsFotos];
    const fotoInput = document.getElementById('edit-foto-pago');
    const reemplazar = document.getElementById('edit-pago-reemplazar-fotos')?.checked;

    if (fotoInput?.files?.length) {
      const newUrls = [];
      for (const file of fotoInput.files) {
        const compressed = await compressImage(file);
        newUrls.push(await uploadToStorage(compressed));
      }
      arrayUrlsFotos = reemplazar ? newUrls : [...arrayUrlsFotos, ...newUrls];
    }
    payload.array_urls_fotos = arrayUrlsFotos;
    payload.url_foto = null;
  } else {
    let arrayUrlsFotos = Array.isArray(mov.array_urls_fotos) ? [...mov.array_urls_fotos] : [];
    const fotosInput = document.getElementById('edit-fotos-pedido');
    const reemplazar = document.getElementById('edit-pedido-reemplazar-fotos')?.checked;

    if (fotosInput?.files?.length) {
      const newUrls = [];
      for (const file of fotosInput.files) {
        const compressed = await compressImage(file);
        newUrls.push(await uploadToStorage(compressed));
      }
      arrayUrlsFotos = reemplazar ? newUrls : [...arrayUrlsFotos, ...newUrls];
    }
    payload.array_urls_fotos = arrayUrlsFotos;
  }

  const { error } = await getSupabase().from('movimientos').update(payload).eq('id', id);
  if (error) throw error;

  closeModal();
  await fetchMovimientos();
  showSuccessToast('Actualizado');
}

function openEditAsociado(id) {
  const asociado = asociadosData.find((a) => a.id === id);
  if (!asociado) return;

  const bodyHtml = `
    <div class="space-y-md">
      <div>
        <label class="block font-label-md text-label-md text-on-surface-variant mb-xs">Nombre Completo</label>
        <input class="form-input w-full rounded-lg border-outline-variant bg-surface px-md py-sm" id="edit-asoc-nombre" type="text" value="${escapeHtml(asociado.nombre_nuevo)}">
      </div>
      <div>
        <label class="block font-label-md text-label-md text-on-surface-variant mb-xs">Teléfono</label>
        <input class="form-input w-full rounded-lg border-outline-variant bg-surface px-md py-sm" id="edit-asoc-telefono" type="tel" value="${escapeHtml(asociado.telefono || '')}">
      </div>
      <div>
        <label class="block font-label-md text-label-md text-on-surface-variant mb-xs">Correo</label>
        <input class="form-input w-full rounded-lg border-outline-variant bg-surface px-md py-sm" id="edit-asoc-correo" type="email" value="${escapeHtml(asociado.correo || '')}">
      </div>
      <div>
        <label class="block font-label-md text-label-md text-on-surface-variant mb-xs">Recomendador</label>
        <input class="form-input w-full rounded-lg border-outline-variant bg-surface px-md py-sm" id="edit-asoc-recomendador" type="text" value="${escapeHtml(asociado.recomendador || '')}">
      </div>
      <div>
        <label class="block font-label-md text-label-md text-on-surface-variant mb-xs">Foto INE actual</label>
        ${
          asociado.url_ine
            ? `<div class="mb-sm">${renderFotoThumbHtml({
                url: asociado.url_ine,
                alt: `INE de ${asociado.nombre_nuevo}`,
                filename: `ine-${String(asociado.nombre_nuevo || 'asociado').replace(/\s+/g, '-')}.jpg`,
                titulo: `INE - ${asociado.nombre_nuevo}`,
                wrapClass: 'w-full h-32 rounded-lg',
                compact: false,
                pendiente: esUrlFotoLocal(asociado.url_ine, asociado),
              })}</div>`
            : '<p class="text-outline font-label-md text-label-md mb-sm">Sin foto</p>'
        }
        <input accept="image/*" class="hidden" id="edit-foto-ine" type="file">
        <div class="w-full h-24 border-2 border-dashed border-outline-variant rounded-xl bg-surface-container-low flex flex-col items-center justify-center cursor-pointer hover:bg-surface-container transition-colors" data-default-label="Nueva foto INE" id="dropzone-edit-ine">
          <span class="font-label-md text-label-md text-outline">Nueva foto INE</span>
        </div>
        <div class="preview-grid hidden" id="preview-modal"></div>
      </div>
    </div>
  `;

  openModal('Editar asociado', bodyHtml, () => saveEditAsociado(id));
  setupDropzone('dropzone-edit-ine', 'edit-foto-ine', 'preview-modal');
  cargarFotosIneVisibles(document.getElementById('modal-editar-body'));
}

async function saveEditAsociado(id) {
  const asociado = asociadosData.find((a) => a.id === id);
  if (!asociado) return;

  const nombre = normalizeClienteNombre(document.getElementById('edit-asoc-nombre')?.value.trim() || '');
  const telefono = document.getElementById('edit-asoc-telefono')?.value.trim();
  const correo = document.getElementById('edit-asoc-correo')?.value.trim();
  const recomendador = document.getElementById('edit-asoc-recomendador')?.value.trim();

  if (!nombre) {
    alert('Ingrese un nombre válido.');
    return;
  }

  const payload = {
    nombre_nuevo: nombre,
    telefono: telefono || null,
    correo: correo || null,
    recomendador: recomendador || null,
  };

  const fotoInput = document.getElementById('edit-foto-ine');
  if (fotoInput?.files?.[0]) {
    const compressed = await compressImage(fotoInput.files[0]);
    payload.url_ine = await uploadToStorage(compressed, 'ine_fotos');
  } else {
    payload.url_ine = asociado.url_ine;
  }

  const { error } = await getSupabase().from('asociados').update(payload).eq('id', id);
  if (error) throw error;

  closeModal();
  await fetchAsociados();
  showSuccessToast('Actualizado');
}

async function confirmDeleteDouble(titulo, detalle) {
  if (!confirm(`${titulo}\n\n${detalle}`)) return false;
  if (!confirm('Confirma de nuevo: sí, eliminar permanentemente.')) return false;
  return true;
}

async function deleteMovimiento(id) {
  const mov = movimientosData.find((m) => m.id === id);
  if (!mov) return;

  const tipo = mov.tipo === 'pedido' ? 'pedido' : 'pago';
  const ok = await confirmDeleteDouble(
    `Eliminar ${tipo}`,
    `${mov.cliente} — ${formatMoney(mov.monto)}\n${formatFecha(getMovimientoFecha(mov))}`
  );
  if (!ok) return;

  const { error } = await getSupabase().from('movimientos').delete().eq('id', id);
  if (error) throw error;

  await fetchMovimientos();
  showSuccessToast('Registro eliminado');
}

async function deleteAsociado(id) {
  const asociado = asociadosData.find((a) => a.id === id);
  if (!asociado) return;

  const ok = await confirmDeleteDouble(
    'Eliminar asociado',
    `${asociado.nombre_nuevo}\n${formatFecha(asociado.created_at)}`
  );
  if (!ok) return;

  const { error } = await getSupabase().from('asociados').delete().eq('id', id);
  if (error) throw error;

  await fetchAsociados();
  showSuccessToast('Asociado eliminado');
}

function setupEditDelegation(containerId, type) {
  const container = document.getElementById(containerId);
  if (!container) return;

  container.addEventListener('click', async (event) => {
    const renameBtn = event.target.closest('.btn-rename-cliente');
    if (renameBtn) {
      if (!requiereInternet('cambiar el nombre de un cliente')) return;
      openRenameClienteGrupo(renameBtn.dataset.cliente);
      return;
    }

    const resolverBtn = event.target.closest('.btn-resolver-foto-pendiente');
    if (resolverBtn) {
      const id = Number(resolverBtn.dataset.id);
      if (id < 0) await resolverFotoIlegible(id);
      return;
    }

    const descartarBtn = event.target.closest('.btn-descartar-pendiente');
    if (descartarBtn) {
      const id = Number(descartarBtn.dataset.id);
      if (id < 0) await descartarPendiente(id);
      return;
    }

    const nuevoMovBtn = event.target.closest('.btn-nuevo-mov-cliente');
    if (nuevoMovBtn) {
      openNuevoMovimientoCliente(nuevoMovBtn.dataset.cliente, nuevoMovBtn.dataset.tipo);
      return;
    }

    const shareClienteBtn = event.target.closest('.btn-compartir-cliente');
    if (shareClienteBtn) {
      const icon = shareClienteBtn.innerHTML;
      shareClienteBtn.disabled = true;
      shareClienteBtn.innerHTML = '<span class="material-symbols-outlined text-[0.875rem] animate-spin">progress_activity</span>';
      try {
        await shareClienteWhatsApp(shareClienteBtn.dataset.cliente);
      } finally {
        shareClienteBtn.disabled = false;
        shareClienteBtn.innerHTML = icon;
      }
      return;
    }

    const btnMov = event.target.closest('.btn-editar-movimiento');
    if (btnMov) {
      const id = Number(btnMov.dataset.id);
      if (Number.isNaN(id)) return;
      if (id < 0) return avisoPendiente();
      if (!requiereInternet('editar')) return;
      openEditMovimiento(id);
      return;
    }

    const btnDelMov = event.target.closest('.btn-eliminar-movimiento');
    if (btnDelMov) {
      try {
        const id = Number(btnDelMov.dataset.id);
        if (Number.isNaN(id)) return;
        if (id < 0) return await descartarPendiente(id);
        if (!requiereInternet('eliminar')) return;
        await deleteMovimiento(id);
      } catch (err) {
        console.error(err);
        alert(formatFriendlyError(err, 'Error al eliminar.'));
      }
      return;
    }

    const btnAsoc = event.target.closest('.btn-editar-asociado');
    if (btnAsoc) {
      const id = Number(btnAsoc.dataset.id);
      if (Number.isNaN(id)) return;
      if (id < 0) return avisoPendiente();
      if (!requiereInternet('editar')) return;
      openEditAsociado(id);
      return;
    }

    const btnDelAsoc = event.target.closest('.btn-eliminar-asociado');
    if (btnDelAsoc) {
      try {
        const id = Number(btnDelAsoc.dataset.id);
        if (Number.isNaN(id)) return;
        if (id < 0) return await descartarPendiente(id);
        if (!requiereInternet('eliminar')) return;
        await deleteAsociado(id);
      } catch (err) {
        console.error(err);
        alert(formatFriendlyError(err, 'Error al eliminar.'));
      }
    }
  });
}

// ============================================
// Navegación
// ============================================
function initNavigation() {
  const btnMenu = document.getElementById('btn-menu');
  const btnCloseMenu = document.getElementById('btn-close-menu');
  const drawerOverlay = document.getElementById('drawer-overlay');
  const navDrawer = document.getElementById('nav-drawer');
  const drawerItems = document.querySelectorAll('.nav-drawer-item');
  const bottomNavItems = document.querySelectorAll('.bottom-nav-item');
  const viewSections = document.querySelectorAll('.view-section');

  if (!drawerOverlay || !navDrawer) return;

  function openDrawer() {
    if (!drawerOverlay || !navDrawer) return;
    drawerOverlay.classList.remove('hidden');
    navDrawer.classList.add('drawer-open');
    navDrawer.classList.remove('-translate-x-full');
    setTimeout(() => drawerOverlay.classList.remove('opacity-0'), 10);
  }

  function closeDrawer() {
    if (!drawerOverlay || !navDrawer) return;
    drawerOverlay.classList.add('opacity-0');
    navDrawer.classList.remove('drawer-open');
    navDrawer.classList.add('-translate-x-full');
    setTimeout(() => drawerOverlay.classList.add('hidden'), 300);
  }

  btnMenu?.addEventListener('click', openDrawer);
  btnCloseMenu?.addEventListener('click', closeDrawer);
  drawerOverlay?.addEventListener('click', closeDrawer);

  function switchView(targetId) {
    viewSections.forEach((section) => section.classList.remove('active'));
    document.getElementById(targetId)?.classList.add('active');

    drawerItems.forEach((item) => {
      if (item.dataset.target === targetId) {
        item.style.background = '#E0F7FB';
        item.style.color = '#00667A';
      } else {
        item.style.background = '';
        item.style.color = '';
      }
    });

    bottomNavItems.forEach((item) => {
      if (item.dataset.target === targetId) {
        item.style.background = 'linear-gradient(135deg, #00B2E3, #002855)';
        item.style.color = 'white';
        item.style.minWidth = '100px';
        item.className = 'bottom-nav-item flex flex-col items-center justify-center rounded-2xl px-6 py-2 transition-all active:scale-90';
      } else {
        item.style.background = '';
        item.style.color = '';
        item.style.minWidth = '100px';
        item.className = 'bottom-nav-item flex flex-col items-center justify-center text-on-surface-variant px-6 py-2 hover:bg-surface-container-high transition-all active:scale-90 rounded-2xl';
      }
    });

    if (!drawerOverlay.classList.contains('hidden')) closeDrawer();
    window.scrollTo({ top: 0, behavior: 'smooth' });

    if (targetId === 'vista-clientes') {
      requestAnimationFrame(() => {
        try {
          chartHistoricoInstance?.resize();
          chartBarrasInstance?.resize();
          chartDonaInstance?.resize();
        } catch {}
      });
    } else if (targetId === 'vista-altas') {
      cargarFotosIneVisibles(document.getElementById('historial-altas'));
    }
  }

  switchViewFn = switchView;

  drawerItems.forEach((item) => item.addEventListener('click', () => switchView(item.dataset.target)));
  bottomNavItems.forEach((item) => item.addEventListener('click', () => switchView(item.dataset.target)));
}

// ============================================
// CRUD Clientes (movimientos)
// ============================================
function getFilteredMovimientos() {
  const nombre = document.getElementById('filtro-clientes-nombre')?.value.trim() || '';
  const fecha = document.getElementById('filtro-clientes-fecha')?.value || '';

  // Filtro de filas por nombre y/o fecha
  let filtered = movimientosData.filter(
    (mov) => matchesName(mov.cliente, nombre) && matchesDate(getMovimientoFecha(mov), fecha)
  );

  // El estado de deuda ('deudores' / 'al-dia') SIEMPRE se determina por el balance global del cliente,
  // NO por los movimientos aislados del día o rango filtrado (Corrección #20).
  if (filtroSaldo !== 'todos') {
    const globalGroups = groupByCliente(movimientosData);
    const globalClientesMap = new Set(
      globalGroups
        .filter((g) => (filtroSaldo === 'deudores' ? g.debe > 0.005 : g.debe <= 0.005))
        .map((g) => normalizeClienteKey(g.cliente))
    );
    filtered = filtered.filter((mov) => globalClientesMap.has(normalizeClienteKey(mov.cliente)));
  }

  if (filtroOrigen === 'online') {
    filtered = filtered.filter((mov) => mov.origen === 'online');
  }

  return filtered;
}

// Agrupa movimientos por cliente calculando:
// - totalVentas: volumen bruto total de todos los pedidos (incluye online/pagados)
// - totalCobrable: pedidos que exigen cobro manual (excluye pedidos online 'pagado')
// - totalPedido: alias compatible de totalVentas
// - totalPagado: total de pagos manuales
// - debe: saldo exigible (totalCobrable - totalPagado)
// - movimientos ordenados por fecha efectiva (getMovimientoDateTime)
function groupByCliente(movimientos) {
  const isGlobal = movimientos === movimientosData;
  if (isGlobal && cachedGlobalGroupsArray) {
    return cachedGlobalGroupsArray;
  }

  const groups = new Map();

  movimientos.forEach((mov) => {
    const rawName = mov.cliente ? String(mov.cliente).trim() : '';
    if (!rawName) return;
    const key = getCanonicalClienteNombre(rawName);
    if (!groups.has(key)) {
      groups.set(key, {
        cliente: key,
        movimientos: [],
        totalVentas: 0,
        totalCobrable: 0,
        totalPedido: 0,
        totalPagado: 0,
      });
    }

    const group = groups.get(key);
    group.movimientos.push(mov);

    if (mov.tipo === 'pedido') {
      const monto = Number(mov.monto) || 0;
      group.totalVentas += monto;
      group.totalPedido += monto;
      // Solo pedidos no pagados previamente con Stripe suman a la deuda a cobrar
      if (mov.estado !== 'pagado') {
        group.totalCobrable += monto;
      }
    } else if (mov.tipo === 'pago') {
      group.totalPagado += Number(mov.monto) || 0;
    }
  });

  const result = Array.from(groups.values())
    .map((group) => ({
      ...group,
      debe: group.totalCobrable - group.totalPagado,
      // Orden cronológico descendente por fecha efectiva (Bug #18 / #19)
      movimientos: group.movimientos.sort((a, b) => {
        const diff = getMovimientoDateTime(b) - getMovimientoDateTime(a);
        if (diff !== 0) return diff;
        const diffCreated = new Date(b.created_at || 0) - new Date(a.created_at || 0);
        if (diffCreated !== 0) return diffCreated;
        return (Number(b.id) || 0) - (Number(a.id) || 0);
      }),
    }))
    .sort((a, b) => a.cliente.localeCompare(b.cliente, 'es'));

  if (isGlobal) {
    cachedGlobalGroupsArray = result;
  }

  return result;
}

function pendienteBadgeHtml(row) {
  const fotos = row._fotosPendientes ? ` · ${row._fotosPendientes} foto(s)` : '';
  const titulo = row._errorDetalle || (row._error ? `No se pudo enviar: ${row._error}` : 'Guardado en el teléfono, se enviará al volver el internet');
  const label = row._fotoIlegible ? 'Foto ilegible' : `Por enviar${fotos}`;
  const resolverBtn = row._fotoIlegible
    ? `<button type="button" class="btn-editar btn-resolver-foto-pendiente" data-id="${row.id}" title="Resolver foto ilegible">Resolver</button>`
    : '';
  return `
    <span class="inline-flex items-center gap-1 px-2 py-1 rounded-full text-xs font-bold whitespace-nowrap" style="background:${row._error ? '#FEE2E2' : '#FEF3C7'};color:${row._error ? '#991B1B' : '#92400E'};" title="${escapeHtml(titulo)}">
      <span class="material-symbols-outlined text-[0.875rem]">${row._error ? 'error' : 'schedule'}</span>
      ${escapeHtml(label)}
    </span>
    ${resolverBtn}
    <button type="button" class="btn-eliminar btn-descartar-pendiente" data-id="${row.id}" title="Descartar registro no enviado" aria-label="Descartar registro no enviado">
      <span class="material-symbols-outlined text-[0.875rem]">delete</span>
    </button>`;
}

function renderMovimientoItem(mov) {
  const clienteSlug = escapeHtml(mov.cliente).replace(/\s+/g, '-');
  const esPedido = mov.tipo === 'pedido';
  const tipoLabel = esPedido ? 'Pedido' : 'Pago';
  const stripeColor = esPedido ? '#002855' : '#00A859';
  const badgeBg = esPedido ? '#E0F0FF' : '#D1FAE5';
  const badgeText = esPedido ? '#00667A' : '#004d26';
  const esOnline = mov.origen === 'online';
  const esPagado = mov.tipo === 'pedido' && mov.estado === 'pagado';
  const fotos = obtenerUrlsFotosMovimiento(mov);
  const descripcion = mov.descripcion ? escapeHtml(mov.descripcion) : '';

  let fotosHtml = '';
  if (fotos.length) {
    fotosHtml = `<div class="flex gap-1.5 mt-2 overflow-x-auto pb-1">${fotos
      .map((url, i) => {
        const esLocal = esUrlFotoLocal(url, mov);
        const filename = `${mov.tipo}-${clienteSlug}-${i + 1}.jpg`;
        const titulo = `${tipoLabel} - ${mov.cliente} (${i + 1}/${fotos.length})`;
        return `
          <div class="shrink-0">
            ${renderFotoThumbHtml({
              url,
              alt: `Foto ${i + 1}`,
              filename,
              titulo,
              wrapClass: 'w-12 h-12 rounded-lg',
              compact: true,
              pendiente: esLocal,
            })}
            ${photoActionsHtml(url, filename, true, { titulo, pendiente: esLocal })}
          </div>
        `;
      })
      .join('')}</div>`;
  }

  return `
    <div class="relative pl-3 py-2 first:py-0 mt-2 first:mt-0" style="border-left: 3px solid ${stripeColor};">
      <div class="flex flex-wrap items-start justify-between gap-2">
        <div class="min-w-[9rem] flex-1">
          <div class="flex items-center gap-2 flex-wrap">
            <span class="px-2 py-0.5 rounded-full text-[0.75rem] font-bold uppercase tracking-wider"
                  style="background: ${badgeBg}; color: ${badgeText};">${tipoLabel}</span>
            ${esOnline ? '<span class="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[0.75rem] sm:text-[0.75rem] font-bold uppercase tracking-wider flex-shrink-0 whitespace-nowrap" style="background: #E0F7FB; color: #00667A;"><span class="material-symbols-outlined text-[0.75rem]">language</span> Online</span>' : ''}
            ${esPagado ? '<span class="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[0.75rem] sm:text-[0.75rem] font-bold uppercase tracking-wider flex-shrink-0 whitespace-nowrap" style="background: #D1FAE5; color: #047857;"><span class="material-symbols-outlined text-[0.75rem]">check_circle</span> Pagado</span>' : ''}
            <span class="font-semibold text-on-surface text-[0.9375rem]">${formatMoney(mov.monto)}</span>
          </div>
          ${descripcion ? `<p class="text-xs text-outline mt-1">${descripcion}</p>` : ''}
          ${esOnline && mov.usuario_id && perfilesAdminData[mov.usuario_id] ? `
            <div class="flex flex-wrap gap-x-4 gap-y-0.5 mt-1">
              ${perfilesAdminData[mov.usuario_id].telefono ? `<span class="text-[0.75rem] font-semibold text-[#00667A] flex items-center gap-1"><span class="material-symbols-outlined text-[0.75rem]">call</span> ${escapeHtml(perfilesAdminData[mov.usuario_id].telefono)}</span>` : ''}
              ${perfilesAdminData[mov.usuario_id].nombre ? `<span class="text-[0.75rem] text-outline flex items-center gap-1"><span class="material-symbols-outlined text-[0.75rem]">person</span> ${escapeHtml(perfilesAdminData[mov.usuario_id].nombre + ' ' + (perfilesAdminData[mov.usuario_id].apellidos || ''))}</span>` : ''}
              ${perfilesAdminData[mov.usuario_id].ciudad ? `<span class="text-[0.75rem] text-outline flex items-center gap-1"><span class="material-symbols-outlined text-[0.75rem]">location_on</span> ${escapeHtml(perfilesAdminData[mov.usuario_id].ciudad)}</span>` : ''}
            </div>
          ` : ''}
          <p class="text-[0.75rem] text-outline mt-1">
            ${formatFecha(getMovimientoFecha(mov))}${mov.hora ? ` \u00B7 ${formatHora(mov.hora)}` : ''}
          </p>
        </div>
        <div class="flex items-center gap-1 shrink-0">
          ${mov._pendiente ? pendienteBadgeHtml(mov) : `
          <button type="button" class="btn-editar btn-editar-movimiento" data-id="${mov.id}">
            <span class="material-symbols-outlined text-[0.875rem]" data-icon="edit">edit</span>
            Editar
          </button>
          <button type="button" class="btn-eliminar btn-eliminar-movimiento" data-id="${mov.id}" title="Eliminar">
            <span class="material-symbols-outlined text-[0.875rem]">delete</span>
          </button>`}
        </div>
      </div>
      ${mov._pendiente && mov._errorDetalle ? `<p class="text-[0.75rem] font-semibold mt-1 px-2 py-1 rounded-lg break-words" style="background:#FEE2E2;color:#991B1B;">${escapeHtml(mov._errorDetalle)}</p>` : ''}
      ${fotosHtml}
    </div>
  `;
}

// Devuelve los movimientos del "ciclo actual" del cliente: los posteriores a
// la última vez que su saldo quedó en cero o a favor.
// Ordenado por fecha efectiva ascendente (Bug #18).
function getMovimientosCicloActual(clienteNombre) {
  const key = normalizeClienteKey(clienteNombre);
  if (!key) return [];
  if (cachedCiclosMap.has(key)) return cachedCiclosMap.get(key);

  const movs = movimientosData
    .filter((m) => normalizeClienteKey(m.cliente) === key)
    .slice()
    .sort((a, b) => {
      const diff = getMovimientoDateTime(a) - getMovimientoDateTime(b);
      if (diff !== 0) return diff;
      const diffCreated = new Date(a.created_at || 0) - new Date(b.created_at || 0);
      if (diffCreated !== 0) return diffCreated;
      return (Number(a.id) || 0) - (Number(b.id) || 0);
    });

  let balance = 0;
  let inicio = 0;
  movs.forEach((m, i) => {
    // Solo pedidos cobrables suman al saldo pendiente
    if (m.tipo === 'pedido' && m.estado !== 'pagado') balance += Number(m.monto);
    else if (m.tipo === 'pago') balance -= Number(m.monto);
    // Cada vez que el saldo llega a cero (o a favor), se cierra el ciclo.
    if (balance <= 0.005) inicio = i + 1;
  });

  const ciclo = movs.slice(inicio);
  cachedCiclosMap.set(key, ciclo);
  return ciclo;
}

function buildClienteWhatsAppText(group) {
  let text = `*Betterorden*\n${group.cliente}\n\n`;

  if (group.debe > 0.005) {
    text += `*Debe: ${formatMoney(group.debe)}*\n`;
  } else if (group.debe < -0.005) {
    text += `✅ Al día (saldo a favor: ${formatMoney(Math.abs(group.debe))})\n`;
  } else {
    text += `✅ Al día. Sin adeudos.\n`;
  }

  return text.trim();
}

function getFotosPedidosCliente(clienteNombre, maxFotos = 12) {
  const seen = new Set();
  const urls = [];

  // Solo fotos del ciclo actual (deuda vigente). Si el cliente está al día,
  // el ciclo está vacío y no se comparte ninguna foto.
  getMovimientosCicloActual(clienteNombre).forEach((m) => {
    const list = [];
    if (m.url_foto) list.push(m.url_foto);
    if (Array.isArray(m.array_urls_fotos)) list.push(...m.array_urls_fotos);
    list.forEach((u) => {
      const clean = typeof u === 'string' ? u.trim() : '';
      if (clean && !clean.startsWith('blob:') && !seen.has(clean)) {
        seen.add(clean);
        urls.push(clean);
      }
    });
  });

  return urls.slice(0, maxFotos);
}

// Descarga una imagen individual con timeout defensivo y validación
async function fetchImageBlob(url, { timeoutMs = 12000, maxBytes = 15 * 1024 * 1024 } = {}) {
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const r = await fetch(url, { signal: controller.signal });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    const blob = await r.blob();
    if (!blob || blob.size === 0) throw new Error('Blob vacío');
    if (blob.size > maxBytes) throw new Error(`Imagen excede límite (${blob.size} bytes)`);
    return blob;
  } finally {
    clearTimeout(timeoutId);
  }
}

// Descarga fotos con reporte de progreso opcional (onProgress(completados, total))
async function descargarFotosBlobs(urls, onProgress) {
  let completados = 0;
  const total = urls.length;
  const blobs = await Promise.all(
    urls.map(async (url) => {
      try {
        const blob = await fetchImageBlob(url);
        completados++;
        if (typeof onProgress === 'function') onProgress(completados, total);
        return blob;
      } catch (err) {
        console.warn('fetch_image_failed:', url, err);
        completados++;
        if (typeof onProgress === 'function') onProgress(completados, total);
        return null;
      }
    })
  );
  return blobs.filter(Boolean);
}

// Decodifica un Blob a Bitmap/Image usando primero createImageBitmap (bypass de CSP)
// con redimensionado temprano (resizeWidth) para evitar picos de memoria masivos,
// y fallback a FileReader + dataUrl. NUNCA usa img.src = blob: dentro del generador.
async function decodeImageBlob(blob, targetSize = 400) {
  if (typeof createImageBitmap === 'function') {
    try {
      const resizeOptions = {
        imageOrientation: 'from-image',
        resizeWidth: targetSize,
        resizeQuality: 'high'
      };
      return await createImageBitmap(blob, resizeOptions);
    } catch {
      try {
        return await createImageBitmap(blob, { imageOrientation: 'from-image' });
      } catch (err) {
        console.warn('createImageBitmap fallback to FileReader:', err);
      }
    }
  }

  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const dataUrl = reader.result;
      const img = new Image();
      img.onload = () => resolve(img);
      img.onerror = () => reject(new Error('decode_failed_img_onerror'));
      img.src = dataUrl;
    };
    reader.onerror = () => reject(new Error('filereader_failed'));
    reader.readAsDataURL(blob);
  });
}

// Utilidad segura para dibujar rectángulos redondeados con fallback en Safari < 16.4
function drawRoundRectSafe(ctx, x, y, width, height, radius) {
  if (typeof ctx.roundRect === 'function') {
    ctx.roundRect(x, y, width, height, radius);
  } else {
    // Fallback estándar en canvas antiguo
    ctx.rect(x, y, width, height);
  }
}

// Junta varias fotos en un solo collage con cabecera legible de deuda dentro del JPEG.
// WhatsApp descarta el texto cuando lleva archivos, por lo que el estado de cuenta debe
// dibujarse directamente en los pixeles.
async function crearCollageDesdeBlobs(blobs, infoCliente = {}, targetWidth = 1080) {
  if (!blobs || !blobs.length) return null;

  const gap = 12;
  const padding = 16;
  const initialCols = blobs.length >= 5 ? 3 : blobs.length >= 2 ? 2 : 1;
  const celdaEstimate = Math.floor((targetWidth - padding * 2 - (initialCols - 1) * gap) / initialCols);

  // Decodificar todos los blobs ya redimensionados a `celdaEstimate` para no saturar memoria
  const decodedItems = [];
  for (const blob of blobs) {
    try {
      const drawable = await decodeImageBlob(blob, celdaEstimate);
      if (drawable) decodedItems.push(drawable);
    } catch (err) {
      console.warn('decode_failed_item:', err);
    }
  }

  if (!decodedItems.length) return null;

  // Recalcular grid exacto con las imágenes que realmente se pudieron decodificar
  const validCount = decodedItems.length;
  let cols = 1;
  if (validCount >= 5) cols = 3;
  else if (validCount >= 2) cols = 2;

  const rows = Math.ceil(validCount / cols);
  const availableWidth = targetWidth - padding * 2 - (cols - 1) * gap;
  const celda = Math.floor(availableWidth / cols);
  const headerHeight = Math.round(160 * (targetWidth / 1080));

  const canvas = document.createElement('canvas');
  try {
    canvas.width = targetWidth;
    canvas.height = headerHeight + padding + rows * celda + (rows - 1) * gap + padding;

    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('canvas_context_unavailable');

    // Fondo blanco general
    ctx.fillStyle = '#FFFFFF';
    ctx.fillRect(0, 0, canvas.width, canvas.height);

    // --- Cabecera de cobranza dentro del JPEG ---
    const grad = ctx.createLinearGradient(0, 0, canvas.width, 0);
    grad.addColorStop(0, '#002855');
    grad.addColorStop(1, '#00B2E3');
    ctx.fillStyle = grad;
    ctx.fillRect(0, 0, canvas.width, headerHeight);

    // Marca
    const scaleFactor = targetWidth / 1080;
    ctx.fillStyle = '#FFFFFF';
    ctx.font = `bold ${Math.round(36 * scaleFactor)}px sans-serif`;
    ctx.fillText('Betterorden', padding + 8, Math.round(48 * scaleFactor));

    // Subtítulo
    ctx.font = `${Math.round(18 * scaleFactor)}px sans-serif`;
    ctx.fillStyle = 'rgba(255, 255, 255, 0.85)';
    ctx.fillText('Resumen de cuenta y pedidos', padding + 8, Math.round(76 * scaleFactor));

    // Nombre del cliente
    const clienteNombre = infoCliente.cliente || 'Cliente';
    ctx.font = `bold ${Math.round(28 * scaleFactor)}px sans-serif`;
    ctx.fillStyle = '#FFFFFF';
    const boxWidth = Math.round(300 * scaleFactor);
    const boxHeight = Math.round(110 * scaleFactor);
    const boxX = canvas.width - padding - boxWidth;
    const boxY = Math.round(25 * scaleFactor);

    const maxNombreWidth = boxX - padding - 20;
    let nombreRender = clienteNombre;
    if (ctx.measureText(nombreRender).width > maxNombreWidth) {
      while (nombreRender.length > 4 && ctx.measureText(nombreRender + '...').width > maxNombreWidth) {
        nombreRender = nombreRender.slice(0, -1);
      }
      nombreRender += '...';
    }
    ctx.fillText(nombreRender, padding + 8, Math.round(126 * scaleFactor));

    // Fecha / Hora de corte
    const fechaCorte = new Date().toLocaleDateString('es-MX', {
      day: 'numeric',
      month: 'short',
      year: 'numeric',
      hour: '2-digit',
      minute: '2-digit'
    });
    ctx.font = `${Math.round(15 * scaleFactor)}px sans-serif`;
    ctx.fillStyle = 'rgba(255, 255, 255, 0.8)';
    ctx.fillText(`Corte: ${fechaCorte}`, padding + 8, Math.round(148 * scaleFactor));

    // Caja de Estado / Saldo a la derecha
    const saldo = typeof infoCliente.debe === 'number' ? infoCliente.debe : 0;
    const esDeuda = saldo > 0.005;
    const esFavor = saldo < -0.005;

    ctx.fillStyle = esDeuda ? '#FEF2F2' : '#ECFDF5';
    ctx.strokeStyle = esDeuda ? '#DC2626' : '#00A859';
    ctx.lineWidth = Math.max(2, Math.round(3 * scaleFactor));
    ctx.beginPath();
    drawRoundRectSafe(ctx, boxX, boxY, boxWidth, boxHeight, Math.round(14 * scaleFactor));
    ctx.fill();
    ctx.stroke();

    ctx.fillStyle = esDeuda ? '#991B1B' : '#065F46';
    ctx.font = `bold ${Math.round(16 * scaleFactor)}px sans-serif`;
    ctx.textAlign = 'center';
    const labelTexto = esDeuda ? 'TOTAL A PAGAR' : esFavor ? 'SALDO A FAVOR' : 'CUENTA AL DÍA';
    ctx.fillText(labelTexto, boxX + boxWidth / 2, boxY + Math.round(35 * scaleFactor));

    ctx.font = `bold ${Math.round(32 * scaleFactor)}px sans-serif`;
    ctx.fillStyle = esDeuda ? '#DC2626' : '#00A859';
    const montoTexto = formatMoney(Math.abs(saldo));
    ctx.fillText(montoTexto, boxX + boxWidth / 2, boxY + Math.round(78 * scaleFactor));
    ctx.textAlign = 'left';

    // --- Dibujar miniaturas de pedidos en cuadrícula ---
    const gridStartY = headerHeight + padding;
    decodedItems.forEach((img, i) => {
      const col = i % cols;
      const row = Math.floor(i / cols);
      const x = padding + col * (celda + gap);
      const y = gridStartY + row * (celda + gap);

      const imgW = img.width || 1;
      const imgH = img.height || 1;
      const escala = Math.max(celda / imgW, celda / imgH);
      const dw = imgW * escala;
      const dh = imgH * escala;
      const dx = x + (celda - dw) / 2;
      const dy = y + (celda - dh) / 2;

      ctx.save();
      ctx.beginPath();
      drawRoundRectSafe(ctx, x, y, celda, celda, Math.round(10 * scaleFactor));
      ctx.clip();
      ctx.drawImage(img, dx, dy, dw, dh);

      // Borde sutil para cada foto
      ctx.strokeStyle = 'rgba(0,0,0,0.08)';
      ctx.lineWidth = 2;
      ctx.strokeRect(x, y, celda, celda);
      ctx.restore();
    });

    let blob = await canvasToJpegBlob(canvas, 0.8);
    // Reintento con dimensiones/calidad reducidas si exporta null (Paso 6 del plan)
    if (!blob && targetWidth > 720) {
      console.warn('Reintentando collage con resolución 720px y calidad 0.68...');
      return await crearCollageDesdeBlobs(blobs, infoCliente, 720);
    }

    if (!blob) throw new Error('canvas_export_failed');

    const safeCliente = (infoCliente.cliente || 'cliente').toLowerCase().replace(/[^a-z0-9]/g, '_');
    return new File([blob], `cobro_${safeCliente}.jpg`, { type: 'image/jpeg' });
  } finally {
    // Liberar memoria de ImageBitmaps
    decodedItems.forEach((item) => {
      if (typeof item.close === 'function') {
        try { item.close(); } catch {}
      }
    });
    canvas.width = 0;
    canvas.height = 0;
  }
}

// Exporta un canvas a JPEG de forma robusta. En caso de ausencia o fallo de toBlob,
// convierte toDataURL mediante atob -> Uint8Array -> Blob sin hacer peticiones fetch (que fallarían por CSP).
async function canvasToJpegBlob(canvas, quality = 0.8) {
  const viaToBlob = await new Promise((resolve) => {
    if (typeof canvas.toBlob !== 'function') {
      resolve(null);
      return;
    }
    try {
      canvas.toBlob(resolve, 'image/jpeg', quality);
    } catch (err) {
      console.warn('canvas.toBlob failed:', err);
      resolve(null);
    }
  });
  if (viaToBlob) return viaToBlob;

  try {
    const dataUrl = canvas.toDataURL('image/jpeg', quality);
    const parts = dataUrl.split(',');
    if (parts.length !== 2) throw new Error('data_url_invalid');
    const binary = atob(parts[1]);
    const len = binary.length;
    const bytes = new Uint8Array(len);
    for (let i = 0; i < len; i++) {
      bytes[i] = binary.charCodeAt(i);
    }
    return new Blob([bytes], { type: 'image/jpeg' });
  } catch (err) {
    console.error('canvasToJpegBlob fallback conversion error:', err);
    return null;
  }
}

// Estado del modal de compartir en 2 tiempos
let currentShareState = {
  clienteNombre: '',
  group: null,
  text: '',
  file: null,
  previewObjectUrl: null,
};

function cleanupShareModalState() {
  if (currentShareState.previewObjectUrl) {
    URL.revokeObjectURL(currentShareState.previewObjectUrl);
    currentShareState.previewObjectUrl = null;
  }
  currentShareState = {
    clienteNombre: '',
    group: null,
    text: '',
    file: null,
    previewObjectUrl: null,
  };
}

// Abre el modal de compartir y prepara el collage en segundo plano.
// El tap final en "Compartir WhatsApp" será el que invoque navigator.share de forma inmediata
// para no perder la activación de usuario en Safari / WebViews.
async function openShareClienteModal(clienteNombre) {
  if (!clienteNombre) return;
  const group = groupByCliente(movimientosData).find(
    (g) => normalizeClienteKey(g.cliente) === normalizeClienteKey(clienteNombre)
  );
  if (!group) return;

  cleanupShareModalState();

  const modal = document.getElementById('modal-compartir-cobro');
  const infoEl = document.getElementById('modal-compartir-info');
  const progresoEl = document.getElementById('modal-compartir-progreso');
  const progresoTexto = document.getElementById('modal-compartir-progreso-texto');
  const previewWrap = document.getElementById('modal-compartir-preview-wrap');
  const previewImg = document.getElementById('modal-compartir-preview-img');
  const errorEl = document.getElementById('modal-compartir-error');
  const btnDescargar = document.getElementById('modal-compartir-btn-descargar');
  const btnShare = document.getElementById('modal-compartir-btn-share');

  if (!modal) {
    window.open(`https://wa.me/?text=${encodeURIComponent(buildClienteWhatsAppText(group))}`, '_blank', 'noopener');
    return;
  }

  const text = buildClienteWhatsAppText(group);
  currentShareState.clienteNombre = clienteNombre;
  currentShareState.group = group;
  currentShareState.text = text;

  const saldoColor = group.debe > 0 ? '#DC2626' : group.debe < 0 ? '#00A859' : '#00B2E3';
  const saldoLabel = group.debe > 0 ? 'Debe' : group.debe < 0 ? 'Saldo a favor' : 'Al corriente';
  infoEl.innerHTML = `
    <div class="flex justify-between items-center">
      <span class="font-bold text-base text-on-surface">${escapeHtml(group.cliente)}</span>
      <span class="font-bold px-2.5 py-0.5 rounded-full text-xs" style="background: ${saldoColor}18; color: ${saldoColor};">
        ${saldoLabel}: ${formatMoney(Math.abs(group.debe))}
      </span>
    </div>
    <p class="text-xs text-outline mt-1">Se preparará el resumen para compartir por WhatsApp.</p>
  `;

  progresoEl.classList.remove('hidden');
  previewWrap.classList.add('hidden');
  errorEl.classList.add('hidden');
  btnDescargar.classList.add('hidden');
  modal.classList.remove('hidden');

  const fotoUrls = getFotosPedidosCliente(clienteNombre);

  if (!fotoUrls.length) {
    progresoEl.classList.add('hidden');
    infoEl.innerHTML += `<p class="text-xs text-on-surface-variant mt-2 italic">Sin fotos de pedidos en el ciclo actual. Se compartirá resumen en texto.</p>`;
    return;
  }

  progresoTexto.textContent = `Descargando fotos (0/${fotoUrls.length})...`;

  try {
    const blobs = await descargarFotosBlobs(fotoUrls, (completados, total) => {
      progresoTexto.textContent = `Descargando fotos (${completados}/${total})...`;
    });

    if (blobs.length) {
      progresoTexto.textContent = 'Generando collage con cabecera de cuenta...';
      const file = await crearCollageDesdeBlobs(blobs, {
        cliente: group.cliente,
        debe: group.debe
      });

      if (file) {
        currentShareState.file = file;
        currentShareState.previewObjectUrl = URL.createObjectURL(file);
        previewImg.src = currentShareState.previewObjectUrl;
        previewWrap.classList.remove('hidden');
        btnDescargar.classList.remove('hidden');
      }
    }
  } catch (err) {
    console.error('collage_preparation_failed:', err);
    errorEl.textContent = 'No se pudo generar el collage de imágenes. Se podrá compartir el mensaje de texto.';
    errorEl.classList.remove('hidden');
  } finally {
    progresoEl.classList.add('hidden');
  }
}

// Acción inmediata al pulsar "Compartir WhatsApp" en el modal.
// Se invoca navigator.share PRIMERO para no consumir la activación del usuario (gesture token).
async function executeShareFromModal() {
  const { group, text, file } = currentShareState;
  if (!group) return;

  const modal = document.getElementById('modal-compartir-cobro');

  // Copiar al portapapeles en segundo plano sin bloquear (sin await antes de share)
  if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
    navigator.clipboard.writeText(text).then(() => {
      showSuccessToast('Mensaje copiado al portapapeles');
    }).catch(() => {});
  }

  if (file && navigator.share && navigator.canShare) {
    const sharePayload = { files: [file] };
    if (navigator.canShare(sharePayload)) {
      try {
        await navigator.share({
          title: `Betterorden - ${group.cliente}`,
          text: text,
          files: [file]
        });
        if (modal) modal.classList.add('hidden');
        cleanupShareModalState();
        return;
      } catch (err) {
        if (err?.name === 'AbortError') return;
        console.warn('navigator.share with collage failed:', err);
      }
    }
  }

  if (navigator.share) {
    try {
      await navigator.share({
        title: `Betterorden - ${group.cliente}`,
        text: text
      });
      if (modal) modal.classList.add('hidden');
      cleanupShareModalState();
      return;
    } catch (err) {
      if (err?.name === 'AbortError') return;
    }
  }

  // Si no hay Web Share, abrir WhatsApp Web / App
  window.open(`https://wa.me/?text=${encodeURIComponent(text)}`, '_blank', 'noopener');
  if (modal) modal.classList.add('hidden');
  cleanupShareModalState();
}

// Fallback de compatibilidad
async function shareClienteWhatsApp(clienteNombre) {
  return openShareClienteModal(clienteNombre);
}

function renderClientes() {
  const container = document.getElementById('historial-clientes');
  if (!container) return;

  updateChipCounts();
  renderDashboard();
  const filtered = getFilteredMovimientos();
  const groups = groupByCliente(filtered);

  if (movimientosData.length === 0) {
    renderEmptyState(container, 'No hay movimientos registrados.');
    return;
  }

  if (groups.length === 0) {
    renderEmptyState(container, 'No hay clientes que coincidan con la búsqueda.');
    return;
  }

  container.innerHTML = groups
    .map((group) => {
      const cliente = escapeHtml(group.cliente);
      const borderColor = group.debe > 0 ? '#DC2626' : group.debe < 0 ? '#00A859' : '#00B2E3';
      const cardBg = group.debe > 0 ? '#FEF2F2' : group.debe < 0 ? '#ECFDF5' : '#FFFFFF';
      const debeClass =
        group.debe > 0
          ? 'font-bold'
          : group.debe < 0
            ? 'font-bold'
            : 'font-bold';
      const debeColor = group.debe > 0 ? '#DC2626' : group.debe < 0 ? '#00A859' : '#00B2E3';
      const debeLabel =
        group.debe > 0 ? 'Debe' : group.debe < 0 ? 'Saldo a favor' : 'Al corriente';

      return `
        <div class="rounded-2xl p-4 flex gap-3 items-start transition-all" style="background: ${cardBg}; border-left: 4px solid ${borderColor}; box-shadow: 0 1px 4px rgba(0,0,0,0.05);">
          <div class="avatar-iniciales w-11 h-11 rounded-full flex items-center justify-center font-bold text-sm shrink-0"
               style="background: ${borderColor}18; color: ${borderColor};">
            ${getInitials(group.cliente)}
          </div>
          <div class="flex-1 min-w-0">
            <div class="flex items-start justify-between gap-2">
              <div class="min-w-0">
                <h4 class="font-semibold text-on-surface break-words leading-tight text-[0.9375rem]">${cliente}</h4>
                <button type="button" class="btn-rename-cliente p-1.5 rounded-full hover:bg-surface-container-high transition-colors active:scale-90 ml-1 shrink-0" data-cliente="${escapeHtml(group.cliente)}" title="Renombrar cliente">
                  <span class="material-symbols-outlined text-[0.875rem]" style="color: #92400E;">edit_square</span>
                </button>
                <button type="button" class="btn-compartir-cliente p-1.5 rounded-full hover:bg-surface-container-high transition-colors active:scale-90 ml-1 shrink-0" data-cliente="${escapeHtml(group.cliente)}" title="Compartir por WhatsApp">
                  <span class="material-symbols-outlined text-[0.875rem]" style="color: #00A859;">share</span>
                </button>
                <div class="flex gap-3 mt-0.5 text-[0.75rem] text-outline flex-wrap">
                  <span>Cobrable: ${formatMoney(group.totalCobrable)}</span>
                  <span>Pagado: ${formatMoney(group.totalPagado)}</span>
                  ${group.totalVentas !== group.totalCobrable ? `<span>Total pedidos: ${formatMoney(group.totalVentas)}</span>` : ''}
                </div>
              </div>
              <div class="text-right shrink-0">
                <p class="text-[0.75rem]" style="color: ${debeColor};">${debeLabel}</p>
                <p class="text-base ${debeClass}" style="color: ${debeColor};">${formatMoney(Math.abs(group.debe))}</p>
              </div>
            </div>
            <div class="flex gap-2 mt-2">
              <button type="button" class="btn-nuevo-mov-cliente flex-1 h-9 rounded-full text-[0.8125rem] font-semibold flex items-center justify-center gap-1 active:scale-95 transition-all" style="background: #E0F7FB; color: #00667A;" data-cliente="${cliente}" data-tipo="pedido">
                <span class="material-symbols-outlined text-[1.125rem]">add_shopping_cart</span> Pedido
              </button>
              <button type="button" class="btn-nuevo-mov-cliente flex-1 h-9 rounded-full text-[0.8125rem] font-semibold flex items-center justify-center gap-1 active:scale-95 transition-all" style="background: #DCFCE7; color: #166534;" data-cliente="${cliente}" data-tipo="pago">
                <span class="material-symbols-outlined text-[1.125rem]">payments</span> Pago
              </button>
            </div>
            <div class="mt-2">
              ${group.movimientos.map(renderMovimientoItem).join('')}
            </div>
          </div>
        </div>
      `;
    })
    .join('');
}

async function fetchMovimientos() {
  const container = document.getElementById('historial-clientes');
  if (!container) return;

  const scrollY = window.scrollY;

  try {
    // Movimientos y perfiles en paralelo (antes era secuencial).
    const [{ data, error }] = await Promise.all([
      getSupabase().from('movimientos').select('*').order('created_at', { ascending: false }),
      fetchPerfilesAdmin(),
    ]);

    if (error) throw error;

    movimientosServidor = data || [];
    mostrandoCopiaLocal = false;
    copiaLocalGuardadaEn = Date.now();
    window.BMStore?.cacheSet('movimientos', movimientosServidor);
    marcarEstadoServidor(true);
  } catch (err) {
    console.error(err);
    const fallaRed = isNetworkError(err);
    if (fallaRed && navigator.onLine) marcarEstadoServidor(false);
    const cached = await window.BMStore?.cacheGet('movimientos');
    if (!cached) {
      const msg = fallaRed
        ? (navigator.onLine
            ? 'Tu teléfono tiene internet, pero el servidor no responde y aún no hay datos guardados en este teléfono.'
            : 'Sin internet y todavía no hay datos guardados en este teléfono. Conéctate una vez para descargarlos.')
        : 'Error al cargar movimientos.';
      renderEmptyState(container, msg);
      updateEstadoConexion();
      return;
    }
    movimientosServidor = cached.value || [];
    mostrandoCopiaLocal = true;
    copiaLocalGuardadaEn = cached.savedAt;
  }

  await rebuildDatosConPendientes();
  updateEstadoConexion();
  requestAnimationFrame(() => window.scrollTo({ top: scrollY, behavior: 'instant' }));
}

async function handlePedidoSubmit(event) {
  event.preventDefault();

  const btn = document.getElementById('btn-guardar-pedido');
  const rawCliente = document.getElementById('pedido-cliente')?.value.trim();
  const monto = parseFloat(document.getElementById('pedido-monto')?.value);
  const descripcion = document.getElementById('pedido-descripcion')?.value.trim();
  const fotosInput = document.getElementById('input-fotos-pedido');

  if (!rawCliente) {
    alert('El nombre del cliente es obligatorio.');
    return;
  }

  if (Number.isNaN(monto) || monto <= 0) {
    alert('Ingrese un monto válido.');
    return;
  }

  const cliente = await resolveClienteNombre(rawCliente, 'pedido-cliente');
  if (!cliente) return;

  if (btn) setButtonLoading(btn, true);

  try {
    const { enCola, motivo } = await guardarRegistro({
      table: 'movimientos',
      payload: {
        cliente,
        tipo: 'pedido',
        monto,
        descripcion: descripcion || null,
        array_urls_fotos: [],
        fecha: getTodayLocalDateString(),
      },
      files: fotosInput?.files?.length ? Array.from(fotosInput.files) : [],
    });

    document.getElementById('form-pedido')?.reset();
    document.getElementById('pedido-cliente')?.dispatchEvent(new Event('input'));
    if (fotosInput) fotosInput.value = '';
    clearFilePreview('preview-pedido', 'dropzone-pedido', 'Seleccionar Imágenes', true);
    updatePedidoFechaInfo();

    if (enCola) {
      toastGuardadoEnTelefono(motivo);
      return;
    }
    await fetchMovimientos();
    showSuccessToast('Pedido guardado', {
      actionLabel: 'Ver en Pedidos',
      onAction: () => switchViewFn?.('vista-pedidos'),
    });
  } catch (err) {
    console.error(err);
    alert(formatFriendlyError(err, 'Error al guardar el pedido.'));
  } finally {
    if (btn) setButtonLoading(btn, false);
  }
}

async function handlePagoSubmit(event) {
  event.preventDefault();

  const btn = document.getElementById('btn-guardar-pago');
  const rawCliente = document.getElementById('pago-cliente')?.value.trim();
  const monto = parseFloat(document.getElementById('pago-monto')?.value);
  const descripcion = document.getElementById('pago-descripcion')?.value.trim();
  const fecha = document.getElementById('pago-fecha')?.value;
  const hora = document.getElementById('pago-hora')?.value;
  const fotoInput = document.getElementById('input-foto-pago');

  if (!rawCliente) {
    alert('El nombre del cliente es obligatorio.');
    return;
  }

  if (Number.isNaN(monto) || monto <= 0) {
    alert('Ingrese un monto válido.');
    return;
  }

  const cliente = await resolveClienteNombre(rawCliente, 'pago-cliente');
  if (!cliente) return;

  if (btn) setButtonLoading(btn, true);

  try {
    const { enCola, motivo } = await guardarRegistro({
      table: 'movimientos',
      payload: {
        cliente,
        tipo: 'pago',
        monto,
        descripcion: descripcion || null,
        array_urls_fotos: [],
        fecha: fecha || getTodayLocalDateString(),
        hora: hora || null,
      },
      files: fotoInput?.files?.length ? Array.from(fotoInput.files) : [],
    });

    document.getElementById('form-pago')?.reset();
    document.getElementById('pago-cliente')?.dispatchEvent(new Event('input'));
    autofillPagoFechaHora();
    if (fotoInput) fotoInput.value = '';
    clearFilePreview('preview-pago', 'dropzone-pago', 'Subir Comprobantes');

    if (enCola) {
      toastGuardadoEnTelefono(motivo);
      return;
    }
    await fetchMovimientos();
    showSuccessToast();
  } catch (err) {
    console.error(err);
    alert(formatFriendlyError(err, 'Error al guardar el pago.'));
  } finally {
    if (btn) setButtonLoading(btn, false);
  }
}

// ============================================
// CRUD Altas (Asociados)
// ============================================
function getFilteredAsociados() {
  const nombre = document.getElementById('filtro-altas-nombre')?.value.trim() || '';
  const fecha = document.getElementById('filtro-altas-fecha')?.value || '';

  let filtered = asociadosData.filter(
    (asociado) =>
      matchesName(asociado.nombre_nuevo, nombre) && matchesDate(asociado.created_at, fecha)
  );

  if (filtroAltasSaldo !== 'todos') {
    const groups = groupByCliente(movimientosData);
    const deudores = new Set(
      groups.filter((g) => g.debe > 0.005).map((g) => normalizeClienteKey(g.cliente))
    );
    filtered = filtered.filter((asoc) => {
      const esDeudor = deudores.has(normalizeClienteKey(asoc.nombre_nuevo || ''));
      return filtroAltasSaldo === 'deudores' ? esDeudor : !esDeudor;
    });
  }

  return filtered;
}

function renderAsociados() {
  const container = document.getElementById('historial-altas');
  if (!container) return;

  updateChipCounts();
  const data = getFilteredAsociados();

  if (asociadosData.length === 0) {
    renderEmptyState(container, 'No hay asociados registrados.');
    return;
  }

  if (data.length === 0) {
    renderEmptyState(container, 'No hay asociados que coincidan con la búsqueda.');
    return;
  }

  container.innerHTML = data
    .map((asociado) => {
      const nombre = escapeHtml(asociado.nombre_nuevo);
      const fotoUrl = asociado.url_ine || '';
      const fotoFilename = `ine-${nombre.replace(/\s+/g, '-')}.jpg`;

      return `
        <div class="rounded-2xl p-4 flex flex-col gap-3 transition-all" style="background: #FFFFFF; border-left: 4px solid #00B2E3; box-shadow: 0 1px 4px rgba(0,0,0,0.05);">
          <div class="flex items-center gap-3">
            <div class="avatar-iniciales w-11 h-11 rounded-full flex items-center justify-center font-bold text-sm shrink-0"
                 style="background: #E0F7FB; color: #00667A;">
              ${getInitials(asociado.nombre_nuevo)}
            </div>
            <div class="flex-1 min-w-0">
              <h4 class="font-semibold text-on-surface break-words leading-tight text-[0.9375rem]">${nombre}</h4>
              ${
                asociado.recomendador
                  ? `<p class="text-[0.75rem] text-outline truncate">Recomendada por: ${escapeHtml(asociado.recomendador)}</p>`
                  : ''
              }
              ${
                asociado.telefono
                  ? `<p class="text-[0.75rem] text-outline">${escapeHtml(asociado.telefono)}</p>`
                  : ''
              }
              <p class="text-[0.75rem] text-outline mt-1">${formatFecha(asociado.created_at)}</p>
              ${asociado._pendiente && asociado._errorDetalle ? `<p class="text-[0.75rem] font-semibold mt-1 px-2 py-1 rounded-lg break-words" style="background:#FEE2E2;color:#991B1B;">${escapeHtml(asociado._errorDetalle)}</p>` : ''}
            </div>
            <div class="flex items-center gap-2 shrink-0">
              ${asociado._pendiente ? pendienteBadgeHtml(asociado) : `
              <button type="button" class="btn-editar btn-editar-asociado" data-id="${asociado.id}">
                <span class="material-symbols-outlined text-[0.875rem]" data-icon="edit">edit</span>
                Editar
              </button>
              <button type="button" class="btn-eliminar btn-eliminar-asociado" data-id="${asociado.id}" title="Eliminar">
                <span class="material-symbols-outlined text-[0.875rem]">delete</span>
              </button>`}
            </div>
          </div>
          ${
            fotoUrl
              ? (() => {
                  const esLocal = esUrlFotoLocal(fotoUrl, asociado);
                  const titulo = `INE - ${asociado.nombre_nuevo}`;
                  return `<div>
                    ${renderFotoThumbHtml({
                      url: fotoUrl,
                      alt: `INE de ${asociado.nombre_nuevo}`,
                      filename: fotoFilename,
                      titulo,
                      wrapClass: 'w-full h-32 rounded-xl',
                      compact: false,
                      pendiente: esLocal,
                    })}
                    ${photoActionsHtml(fotoUrl, fotoFilename, false, { titulo, pendiente: esLocal })}
                  </div>`;
                })()
              : ''
          }
        </div>
      `;
    })
    .join('');

  if (document.getElementById('vista-altas')?.classList.contains('active')) {
    cargarFotosIneVisibles(container);
  }
}

async function fetchAsociados() {
  const container = document.getElementById('historial-altas');
  if (!container) return;

  try {
    const { data, error } = await getSupabase()
      .from('asociados')
      .select('*')
      .order('created_at', { ascending: false });

    if (error) throw error;

    asociadosServidor = data || [];
    window.BMStore?.cacheSet('asociados', asociadosServidor);
    marcarEstadoServidor(true);
  } catch (err) {
    console.error(err);
    const fallaRed = isNetworkError(err);
    if (fallaRed && navigator.onLine) marcarEstadoServidor(false);
    const cached = await window.BMStore?.cacheGet('asociados');
    if (!cached) {
      const msg = fallaRed
        ? (navigator.onLine
            ? 'El servidor no responde y aún no hay asociados guardados en este teléfono.'
            : 'Sin internet: aún no hay asociados guardados en este teléfono.')
        : 'Error al cargar asociados.';
      renderEmptyState(container, msg);
      return;
    }
    asociadosServidor = cached.value || [];
  }
  await rebuildAsociadosConPendientes();
}

async function handleAltasSubmit(event) {
  event.preventDefault();

  const btn = document.getElementById('btn-guardar-asociado');
  const nombre = normalizeClienteNombre(document.getElementById('altas-nombre')?.value.trim() || '');
  const telefono = document.getElementById('altas-telefono')?.value.trim();
  const correo = document.getElementById('altas-correo')?.value.trim();
  const recomendador = document.getElementById('altas-recomendador')?.value.trim();
  const fotoInput = document.getElementById('input-foto-ine');

  if (!nombre) {
    alert('Ingrese un nombre válido.');
    return;
  }

  if (btn) setButtonLoading(btn, true);

  try {
    const { enCola, motivo } = await guardarRegistro({
      table: 'asociados',
      payload: {
        nombre_nuevo: nombre,
        telefono: telefono || null,
        correo: correo || null,
        recomendador: recomendador || null,
        url_ine: null,
      },
      files: fotoInput?.files?.[0] ? [fotoInput.files[0]] : [],
      bucket: 'ine_fotos',
      photoField: 'url_ine',
    });

    document.getElementById('form-altas')?.reset();
    if (fotoInput) fotoInput.value = '';
    clearFilePreview('preview-ine', 'dropzone-ine', 'Subir Identificación');

    if (enCola) {
      toastGuardadoEnTelefono(motivo);
      return;
    }
    await fetchAsociados();
    showSuccessToast();
  } catch (err) {
    console.error(err);
    alert(formatFriendlyError(err, 'Error al guardar el asociado.'));
  } finally {
    if (btn) setButtonLoading(btn, false);
  }
}

// ============================================
// Filtros de saldo (deudores / al día)
// ============================================
function updateChipCounts() {
  const groups = groupByCliente(movimientosData);
  const total = groups.length;
  const deudores = groups.filter((g) => g.debe > 0.005).length;
  const alDia = total - deudores;

  const onlineClientKeys = new Set(
    movimientosData
      .filter((m) => m.origen === 'online' && m.cliente)
      .map((m) => normalizeClienteKey(m.cliente))
  );

  const setCount = (id, val) => {
    const el = document.getElementById(id);
    if (el) el.textContent = val;
  };
  setCount('count-todos', total);
  setCount('count-deudores', deudores);
  setCount('count-al-dia', alDia);
  setCount('count-online', onlineClientKeys.size);

  const allAsoc = asociadosData.length;
  const deudoresSet = new Set(groups.filter((g) => g.debe > 0.005).map((g) => normalizeClienteKey(g.cliente)));
  const asocDeudores = asociadosData.filter((a) => a.nombre_nuevo && deudoresSet.has(normalizeClienteKey(a.nombre_nuevo))).length;
  const asocAlDia = allAsoc - asocDeudores;

  setCount('count-altas-todos', allAsoc);
  setCount('count-altas-deudores', asocDeudores);
  setCount('count-altas-al-dia', asocAlDia);

  // Semanal
  const currentWeek = getWeekRange();
  const semanalGroups = groupByCliente(
    movimientosData.filter(
      (m) => m.tipo === 'pedido' && isSameWeek(getMovimientoFecha(m), currentWeek)
    )
  );
  const semanalSaldoMap = new Map(groups.map((g) => [normalizeClienteKey(g.cliente), g.debe]));
  const semanalDeudores = semanalGroups.filter(
    (g) => (semanalSaldoMap.get(normalizeClienteKey(g.cliente)) || 0) > 0.005
  ).length;
  const semanalAlDia = semanalGroups.length - semanalDeudores;

  setCount('count-semanal-todos', semanalGroups.length);
  setCount('count-semanal-deudores', semanalDeudores);
  setCount('count-semanal-al-dia', semanalAlDia);
}

function setupChipFiltro(containerId, renderFn, setFiltroFn) {
  const container = document.getElementById(containerId);
  if (!container) return;

  container.addEventListener('click', (e) => {
    const chip = e.target.closest('.chip-filtro');
    if (!chip) return;

    container.querySelectorAll('.chip-filtro').forEach((c) => c.classList.remove('active'));
    chip.classList.add('active');
    setFiltroFn(chip.dataset.filtro);
    renderFn();
  });
}

// ============================================
// Pedidos Semanales
// ============================================
function getWeekRange(referenceDate) {
  const d = referenceDate ? parseLocalDate(referenceDate) : new Date();
  if (!d) {
    const now = new Date();
    now.setHours(0, 0, 0, 0);
    return getWeekRange(formatDateKey(now));
  }
  d.setHours(0, 0, 0, 0);

  const daysSinceFriday = (d.getDay() + 2) % 7;

  const inicio = new Date(d);
  inicio.setDate(d.getDate() - daysSinceFriday);
  inicio.setHours(0, 0, 0, 0);

  const fin = new Date(inicio);
  fin.setDate(inicio.getDate() + 6);
  fin.setHours(23, 59, 59, 999);

  return { inicio, fin };
}

function formatDateShort(date) {
  const d = new Date(date);
  const day = d.getDate();
  const months = ['Ene','Feb','Mar','Abr','May','Jun','Jul','Ago','Sep','Oct','Nov','Dic'];
  return `${day} ${months[d.getMonth()]}`;
}

function getCurrentWeekLabel() {
  const { inicio, fin } = getWeekRange();
  return `Semana: Vie ${formatDateShort(inicio)} - Jue ${formatDateShort(fin)}`;
}

function getNextResetLabel() {
  const { fin } = getWeekRange();
  const reset = new Date(fin);
  reset.setDate(fin.getDate() + 1);
  return `Reinicia el vie ${formatDateShort(reset)}`;
}

function renderSemanaBadge() {
  const badge = document.getElementById('semana-actual-badge');
  if (!badge) return;
  badge.innerHTML = `
    <div>${getCurrentWeekLabel()}</div>
    <div class="text-[0.75rem] font-semibold normal-case tracking-normal mt-0.5 opacity-90">${getNextResetLabel()}</div>
  `;
}

function isSameWeek(dateStr, weekRange) {
  return isDateInRange(dateStr, weekRange.inicio, weekRange.fin);
}

function getWeekKey(dateStr) {
  const { inicio } = getWeekRange(dateStr);
  return formatDateKey(inicio);
}

function getWeekLabelFromKey(key) {
  const { inicio, fin } = getWeekRange(key);
  return `Vie ${formatDateShort(inicio)} - Jue ${formatDateShort(fin)}`;
}

function getFilteredPedidosSemanales() {
  const nombre = document.getElementById('filtro-semanal-nombre')?.value.trim() || '';
  const currentWeek = getWeekRange();

  let weekPedidos = movimientosData.filter(
    (m) => m.tipo === 'pedido' && isSameWeek(getMovimientoFecha(m), currentWeek) && matchesName(m.cliente, nombre)
  );

  if (filtroSemanalSaldo !== 'todos') {
    const allGroups = groupByCliente(movimientosData);
    const deudores = new Set(
      allGroups.filter((g) => g.debe > 0).map((g) => normalizeClienteKey(g.cliente))
    );
    weekPedidos = weekPedidos.filter((p) => {
      const esDeudor = deudores.has(normalizeClienteKey(p.cliente));
      return filtroSemanalSaldo === 'deudores' ? esDeudor : !esDeudor;
    });
  }

  return groupByCliente(weekPedidos);
}

function computeSemanaResumenStats(groups) {
  const allGroups = groupByCliente(movimientosData);
  const saldoMap = new Map(allGroups.map((g) => [normalizeClienteKey(g.cliente), g.debe]));

  // totalMonto representa el volumen total vendido de los pedidos de la semana
  const totalMonto = groups.reduce((sum, g) => sum + (g.totalVentas || g.totalPedido || 0), 0);
  const numClientes = groups.length;
  const numPedidos = groups.reduce(
    (sum, g) => sum + g.movimientos.filter((m) => m.tipo === 'pedido').length,
    0
  );

  return { saldoMap, totalMonto, numClientes, numPedidos };
}

function buildResumenSemanalText(groups, weekLabel, extraHeaderLine) {
  const { totalMonto, numClientes, numPedidos } = computeSemanaResumenStats(groups);

  const allGroups = groupByCliente(movimientosData);
  const deudoresGenerales = allGroups.filter((g) => g.debe > 0);
  const numDeudoresGlobal = deudoresGenerales.length;
  const totalDeudoresGlobal = deudoresGenerales.reduce((s, g) => s + g.debe, 0);

  let text = `*Pedidos Betterorden*\n${weekLabel}\n`;
  if (extraHeaderLine) text += `${extraHeaderLine}\n`;
  text += `\nTotal semana: ${formatMoney(totalMonto)}\n`;
  text += `Clientes: ${numClientes}  |  Pedidos: ${numPedidos}\n`;
  text += `\nDeudores totales: ${numDeudoresGlobal}  |  ${formatMoney(totalDeudoresGlobal)}\n`;

  if (deudoresGenerales.length > 0) {
    text += `\n`;
    deudoresGenerales
      .slice()
      .sort((a, b) => a.cliente.localeCompare(b.cliente, 'es'))
      .forEach((g) => {
        text += `- ${g.cliente}: debe ${formatMoney(g.debe)}\n`;
      });
  }

  return text.trim();
}

function shareResumenSemanal() {
  const currentWeek = getWeekRange();
  const groups = groupByCliente(
    movimientosData.filter(
      (m) => m.tipo === 'pedido' && isSameWeek(getMovimientoFecha(m), currentWeek)
    )
  );

  const hayDeudoresGenerales = groupByCliente(movimientosData).some((g) => g.debe > 0);
  if (!groups.length && !hayDeudoresGenerales) {
    alert('No hay pedidos esta semana ni deudores para compartir.');
    return;
  }

  const weekLabel = getCurrentWeekLabel();
  const text = buildResumenSemanalText(groups, weekLabel, getNextResetLabel());
  window.open(`https://wa.me/?text=${encodeURIComponent(text)}`, '_blank', 'noopener');
}

function shareResumenSemana(weekKey) {
  const groups = groupByCliente(
    movimientosData.filter(
      (m) => m.tipo === 'pedido' && getWeekKey(getMovimientoFecha(m)) === weekKey
    )
  );

  const hayDeudoresGenerales = groupByCliente(movimientosData).some((g) => g.debe > 0);
  if (!groups.length && !hayDeudoresGenerales) {
    alert('No hay pedidos en esta semana ni deudores para compartir.');
    return;
  }

  const weekLabel = `Semana: ${getWeekLabelFromKey(weekKey)}`;
  const text = buildResumenSemanalText(groups, weekLabel);
  window.open(`https://wa.me/?text=${encodeURIComponent(text)}`, '_blank', 'noopener');
}

function renderResumenSemanal(totalMonto, numClientes, numPedidos, numDeudoresGlobal, totalDeudoresGlobal) {
  const container = document.getElementById('resumen-semanal');
  if (!container) return;

  container.classList.remove('hidden');
  container.innerHTML = `
    <div class="grid grid-cols-2 gap-3 mb-3">
      <div class="rounded-xl p-3 text-center" style="background: linear-gradient(135deg, #E0F7FB, #B3E5FC); border-left: 4px solid #00B2E3;">
        <p class="text-[0.75rem] font-bold uppercase tracking-wider" style="color: #00667A;">Esta semana</p>
        <p class="text-lg font-bold" style="color: #00667A;">${formatMoney(totalMonto)}</p>
        <p class="text-[0.75rem] font-semibold" style="color: #00667A; opacity: 0.7;">${numClientes} clientes \u00B7 ${numPedidos} pedidos</p>
      </div>
      <div class="rounded-xl p-3 text-center" style="background: linear-gradient(135deg, #FEE2E2, #FECACA); border-left: 4px solid #DC2626;">
        <p class="text-[0.75rem] font-bold uppercase tracking-wider" style="color: #991B1B;">Deudores</p>
        <p class="text-lg font-bold" style="color: #991B1B;">${formatMoney(totalDeudoresGlobal)}</p>
        <p class="text-[0.75rem] font-semibold" style="color: #991B1B; opacity: 0.7;">${numDeudoresGlobal} deudores</p>
      </div>
    </div>
    <button type="button" id="btn-compartir-semana" class="w-full h-11 mb-4 rounded-full font-button text-button flex items-center justify-center gap-sm transition-all text-white" style="background: linear-gradient(135deg, #00A859, #007A3D); box-shadow: 0 2px 8px rgba(0,168,89,0.3);">
      <span class="material-symbols-outlined text-[1.25rem]">share</span>
      Compartir por WhatsApp
    </button>
  `;
}

function renderPedidosSemanales() {
  const container = document.getElementById('lista-pedidos-semanales');
  if (!container) return;

  updateChipCounts();
  renderSemanaBadge();
  const currentWeek = getWeekRange();
  const allWeekGroups = groupByCliente(
    movimientosData.filter(
      (m) => m.tipo === 'pedido' && isSameWeek(getMovimientoFecha(m), currentWeek)
    )
  );
  const { totalMonto, numClientes, numPedidos } = computeSemanaResumenStats(allWeekGroups);

  const allGroupsForDeudores = groupByCliente(movimientosData);
  const numDeudoresGlobal = allGroupsForDeudores.filter((g) => g.debe > 0).length;
  const totalDeudoresGlobal = allGroupsForDeudores.filter((g) => g.debe > 0).reduce((sum, g) => sum + g.debe, 0);

  renderResumenSemanal(totalMonto, numClientes, numPedidos, numDeudoresGlobal, totalDeudoresGlobal);

  const groups = getFilteredPedidosSemanales();
  const allGroups = groupByCliente(movimientosData);
  const saldoMap = new Map(allGroups.map((g) => [normalizeClienteKey(g.cliente), g.debe]));

  if (movimientosData.length === 0) {
    renderResumenSemanal(0, 0, 0, 0, 0);
    document.getElementById('resumen-semanal')?.classList.add('hidden');
    renderEmptyState(container, 'No hay pedidos registrados.');
    return;
  }

  if (groups.length === 0) {
    renderEmptyState(container, 'No hay pedidos esta semana.');
    return;
  }

  container.innerHTML = groups
    .map((group) => {
      const cliente = escapeHtml(group.cliente);
      const saldo = saldoMap.get(normalizeClienteKey(group.cliente)) || 0;
      const saldoColor = saldo > 0 ? '#DC2626' : saldo < 0 ? '#00A859' : '#00B2E3';
      const saldoLabel = saldo > 0 ? 'Debe' : saldo < 0 ? 'A favor' : 'Al d\u00EDa';

      const pedidosHtml = group.movimientos
        .map((mov) => {
          const desc = mov.descripcion ? escapeHtml(mov.descripcion) : '';
          const fotos = obtenerUrlsFotosMovimiento(mov);
          let fotosHtml = '';
          if (fotos.length) {
            fotosHtml = `<div class="flex gap-1.5 mt-1">${fotos
              .slice(0, 4)
              .map((url, i) =>
                renderFotoThumbHtml({
                  url,
                  alt: `Foto ${i + 1}`,
                  filename: `pedido-${escapeHtml(group.cliente).replace(/\s+/g, '-')}-${i + 1}.jpg`,
                  titulo: `Pedido - ${group.cliente} (${i + 1}/${fotos.length})`,
                  wrapClass: 'w-10 h-10 rounded-lg shrink-0',
                  compact: true,
                  pendiente: esUrlFotoLocal(url, mov),
                })
              )
              .join('')}${fotos.length > 4 ? `<div class="w-10 h-10 rounded-lg flex items-center justify-center text-[0.75rem] font-bold shrink-0" style="background:#E0F7FB;color:#00667A;">+${fotos.length - 4}</div>` : ''}</div>`;
          }

          return `
            <div class="py-1.5 border-t border-outline-variant/10 first:border-0 first:pt-0">
              <div class="flex items-center justify-between">
                <div class="min-w-0">
                  ${desc ? `<p class="text-[0.75rem] text-outline truncate">${desc}</p>` : ''}
                  <p class="text-[0.75rem] text-outline">${formatFecha(getMovimientoFecha(mov))}${mov.hora ? ` \u00B7 ${formatHora(mov.hora)}` : ''}</p>
                </div>
                <p class="text-[0.8125rem] font-bold shrink-0" style="color: #00B2E3;">${formatMoney(mov.monto)}</p>
              </div>
              ${fotosHtml}
            </div>
          `;
        })
        .join('');

      return `
        <div class="rounded-2xl p-4 transition-all" style="background: #FFFFFF; border-left: 4px solid ${saldoColor}; box-shadow: 0 1px 4px rgba(0,0,0,0.05);">
          <div class="flex items-center gap-3 mb-2">
            <div class="avatar-iniciales w-11 h-11 rounded-full flex items-center justify-center font-bold text-sm shrink-0"
                 style="background: ${saldoColor}18; color: ${saldoColor};">
              ${getInitials(group.cliente)}
            </div>
            <div class="flex-1 min-w-0">
              <h4 class="font-semibold text-on-surface break-words leading-tight text-[0.9375rem]">${cliente}</h4>
              <p class="text-[0.75rem] font-bold" style="color: ${saldoColor};">${saldoLabel}: ${formatMoney(Math.abs(saldo))}</p>
            </div>
            <div class="text-right shrink-0">
              <p class="text-[0.75rem] text-outline">Esta semana</p>
              <p class="text-base font-bold" style="color: #00B2E3;">${formatMoney(group.totalPedido)}</p>
            </div>
          </div>
          <div class="mt-1">${pedidosHtml}</div>
        </div>
      `;
    })
    .join('');
}

function renderHistorialSemanas() {
  const container = document.getElementById('historial-semanas');
  if (!container) return;

  const currentWeek = getWeekRange();
  const pedidos = movimientosData.filter(
    (m) => m.tipo === 'pedido' && !isSameWeek(getMovimientoFecha(m), currentWeek)
  );

  if (pedidos.length === 0) {
    renderEmptyState(container, 'No hay semanas anteriores.');
    return;
  }

  const grouped = new Map();
  pedidos.forEach((p) => {
    const key = getWeekKey(getMovimientoFecha(p));
    if (!grouped.has(key)) grouped.set(key, []);
    grouped.get(key).push(p);
  });

  const sortedWeeks = Array.from(grouped.entries()).sort((a, b) => b[0].localeCompare(a[0]));

  container.innerHTML = sortedWeeks
    .map(([weekKey, semanaPedidos]) => {
      const label = getWeekLabelFromKey(weekKey);
      const total = semanaPedidos.reduce((s, p) => s + Number(p.monto), 0);

      const weekGroups = groupByCliente(semanaPedidos);

      const clientsHtml = weekGroups
        .sort((a, b) => a.cliente.localeCompare(b.cliente, 'es'))
        .map((c) => `
          <div class="flex items-center justify-between py-2 border-t border-outline-variant/10 first:border-0 first:pt-0">
            <div class="flex items-center gap-2 min-w-0">
              <div class="w-7 h-7 rounded-full flex items-center justify-center text-[0.75rem] font-bold shrink-0"
                   style="background: #E0F7FB; color: #00667A;">
                ${getInitials(c.cliente)}
              </div>
              <div class="min-w-0">
                <p class="text-[0.8125rem] font-semibold text-on-surface truncate">${escapeHtml(c.cliente)}</p>
                <p class="text-[0.75rem] text-outline">${c.movimientos.length} pedido${c.movimientos.length > 1 ? 's' : ''}</p>
              </div>
            </div>
            <p class="text-[0.8125rem] font-bold shrink-0" style="color: #00B2E3;">${formatMoney(c.totalPedido)}</p>
          </div>
        `)
        .join('');

      return `
        <div class="mb-2">
          <div class="semana-toggle-bar w-full flex items-center justify-between px-4 py-3 rounded-xl transition-colors cursor-pointer select-none focus:outline-none focus:ring-2 focus:ring-[#00B2E3]" style="background: #F3F4F6;" data-week="${weekKey}" role="button" tabindex="0" aria-expanded="false">
            <div class="semana-title-area flex-1">
              <p class="text-[0.8125rem] font-bold text-on-surface">Semana del ${label}</p>
              <p class="text-[0.75rem] text-outline">${semanaPedidos.length} pedidos \u00B7 ${formatMoney(total)} \u00B7 ${weekGroups.length} clientes</p>
            </div>
            <div class="flex items-center gap-2">
              <button type="button" class="share-week-btn flex items-center gap-1 text-[0.75rem] font-semibold text-white px-3 py-1.5 rounded-full z-10 active:scale-95 transition-transform" style="background: #00A859;" data-share-week="${weekKey}">
                <span class="material-symbols-outlined text-[0.875rem]">share</span>
                Compartir
              </button>
              <span class="material-symbols-outlined text-[1.125rem] text-outline transition-transform semana-chevron">expand_more</span>
            </div>
          </div>
          <div class="semana-pedidos hidden px-4 pb-3" data-week-content="${weekKey}">
            ${clientsHtml}
          </div>
        </div>
      `;
    })
    .join('');

  container.querySelectorAll('.semana-toggle-bar').forEach((bar) => {
    const toggleSemana = () => {
      const week = bar.dataset.week;
      const content = container.querySelector(`[data-week-content="${week}"]`);
      const chevron = bar.querySelector('.semana-chevron');
      if (content) {
        const isHidden = content.classList.toggle('hidden');
        bar.setAttribute('aria-expanded', String(!isHidden));
        if (chevron) chevron.style.transform = isHidden ? '' : 'rotate(180deg)';
      }
    };

    bar.addEventListener('click', (e) => {
      if (e.target.closest('.share-week-btn')) return;
      toggleSemana();
    });

    bar.addEventListener('keydown', (e) => {
      if (e.target.closest('.share-week-btn')) return;
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        toggleSemana();
      }
    });
  });
}

// ============================================
// PWA — instalación en iPhone
// ============================================
function isIosDevice() {
  return /iphone|ipad|ipod/i.test(navigator.userAgent);
}

function isStandaloneApp() {
  return (
    window.matchMedia('(display-mode: standalone)').matches ||
    window.navigator.standalone === true
  );
}

function initPwaInstallHint() {
  const banner = document.getElementById('ios-install-banner');
  const dismiss = document.getElementById('ios-install-dismiss');
  if (!banner || !isIosDevice() || isStandaloneApp()) return;
  if (localStorage.getItem('bettermancera-ios-install-dismissed') === '1') return;

  banner.classList.remove('hidden');
  dismiss?.addEventListener('click', () => {
    banner.classList.add('hidden');
    localStorage.setItem('bettermancera-ios-install-dismissed', '1');
  });
}

// ============================================
// Inicialización
// ============================================
document.addEventListener('DOMContentLoaded', () => {
  initNavigation();
  initPwaInstallHint();
  initTamanoLetra();
  initModoSinConexion();

  document.getElementById('btn-modo-pedido')?.addEventListener('click', () => setModoFormulario('pedido'));
  document.getElementById('btn-modo-pago')?.addEventListener('click', () => setModoFormulario('pago'));
  setModoFormulario('pedido');

  setupDropzone('dropzone-pedido', 'input-fotos-pedido', 'preview-pedido', true);
  setupDropzone('dropzone-pago', 'input-foto-pago', 'preview-pago', true);
  setupDropzone('dropzone-ine', 'input-foto-ine', 'preview-ine');

  setupDownloadDelegation('historial-clientes');
  setupDownloadDelegation('historial-altas');
  setupEditDelegation('historial-clientes', 'movimiento');
  setupEditDelegation('historial-altas', 'asociado');
  setupEditDelegation('ranking-morosos-lista');

  setupClienteAutocomplete();
  initModal();
  initVisorFoto();
  setupFotoEvents();

  setupFilterListeners({
    nombreId: 'filtro-clientes-nombre',
    fechaId: 'filtro-clientes-fecha',
    limpiarId: 'filtro-clientes-limpiar',
    onFilter: renderClientes,
    chipContainerId: 'chips-saldo-clientes',
    setFiltroFn: (v) => { filtroSaldo = v; },
  });

  setupFilterListeners({
    nombreId: 'filtro-altas-nombre',
    fechaId: 'filtro-altas-fecha',
    limpiarId: 'filtro-altas-limpiar',
    onFilter: renderAsociados,
    chipContainerId: 'chips-saldo-altas',
    setFiltroFn: (v) => { filtroAltasSaldo = v; },
  });

  setupChipFiltro('chips-saldo-clientes', renderClientes, (v) => {
    if (v === 'online') { filtroOrigen = 'online'; filtroSaldo = 'todos'; }
    else { filtroSaldo = v; filtroOrigen = 'todos'; }
  });
  setupChipFiltro('chips-saldo-altas', renderAsociados, (v) => { filtroAltasSaldo = v; });
  setupChipFiltro('chips-saldo-semanal', renderPedidosSemanales, (v) => { filtroSemanalSaldo = v; });

  autofillPagoFechaHora();

  document.getElementById('form-pedido')?.addEventListener('submit', handlePedidoSubmit);
  document.getElementById('form-pago')?.addEventListener('submit', handlePagoSubmit);
  document.getElementById('form-altas')?.addEventListener('submit', handleAltasSubmit);

  document.getElementById('filtro-semanal-nombre')?.addEventListener('input', debounce(renderPedidosSemanales, 250));

  document.getElementById('resumen-semanal')?.addEventListener('click', (event) => {
    if (event.target.closest('#btn-compartir-semana')) shareResumenSemanal();
  });

  document.getElementById('historial-semanas')?.addEventListener('click', (event) => {
    const btn = event.target.closest('.share-week-btn');
    if (btn) shareResumenSemana(btn.dataset.shareWeek);
  });

  // Modal Compartir Cobro Listeners
  const modalShare = document.getElementById('modal-compartir-cobro');
  const closeShareModal = () => {
    if (modalShare) modalShare.classList.add('hidden');
    cleanupShareModalState();
  };
  document.getElementById('modal-compartir-cerrar')?.addEventListener('click', closeShareModal);
  document.getElementById('modal-compartir-cancelar')?.addEventListener('click', closeShareModal);
  document.getElementById('modal-compartir-btn-share')?.addEventListener('click', executeShareFromModal);
  document.getElementById('modal-compartir-btn-copiar')?.addEventListener('click', async () => {
    if (currentShareState.text && navigator.clipboard) {
      try {
        await navigator.clipboard.writeText(currentShareState.text);
        showSuccessToast('Mensaje copiado al portapapeles');
      } catch {
        showSuccessToast('No se pudo copiar');
      }
    }
  });
  document.getElementById('modal-compartir-btn-descargar')?.addEventListener('click', () => {
    if (currentShareState.file && currentShareState.previewObjectUrl) {
      const a = document.createElement('a');
      a.href = currentShareState.previewObjectUrl;
      a.download = currentShareState.file.name || 'cobro.jpg';
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      showSuccessToast('Descargando imagen...');
    }
  });
  // Modal Meta Semanal Listeners
  const modalMeta = document.getElementById('modal-meta');
  const inputMeta = document.getElementById('input-meta-monto');
  const inputDeudaRef = document.getElementById('input-deuda-ref-monto');
  const openMetaModal = () => {
    if (!modalMeta) return;
    if (inputMeta) inputMeta.value = getStoredMetaSemanal();
    if (inputDeudaRef) inputDeudaRef.value = getStoredDeudaAltaRef();
    modalMeta.classList.remove('hidden');
    inputMeta?.focus();
  };
  const closeMetaModal = () => {
    if (modalMeta) modalMeta.classList.add('hidden');
  };

  document.getElementById('btn-editar-meta')?.addEventListener('click', openMetaModal);
  document.getElementById('modal-meta-cerrar')?.addEventListener('click', closeMetaModal);
  document.getElementById('modal-meta-cancelar')?.addEventListener('click', closeMetaModal);
  document.getElementById('modal-meta-guardar')?.addEventListener('click', () => {
    const valMeta = parseFloat(inputMeta?.value);
    const valDeuda = parseFloat(inputDeudaRef?.value);
    if (Number.isNaN(valMeta) || valMeta <= 0) {
      alert('Ingresa un monto de meta válido mayor a 0');
      return;
    }
    setStoredMetaSemanal(valMeta);
    if (!Number.isNaN(valDeuda) && valDeuda > 0) {
      setStoredDeudaAltaRef(valDeuda);
    }
    renderGamificacion();
    closeMetaModal();
    showSuccessToast('Configuración actualizada');
  });

  updatePedidoFechaInfo();
  setupAuthListeners();

  try {
    getSupabase();
    checkInitialAdminSession();
  } catch (err) {
    console.error(err);
    alert(formatFriendlyError(err, 'Error al conectar con Supabase.'));
  }
});
