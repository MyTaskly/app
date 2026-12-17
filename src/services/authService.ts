import dayjs from "dayjs";
import axios from "./axiosInstance";
import AsyncStorage from "@react-native-async-storage/async-storage";
import {
  STORAGE_KEYS,
  API_BASE_URL,
  API_ENDPOINTS,
} from "../constants/authConstants";

// Estrae il messaggio di errore restituito dal server. FastAPI usa il campo "detail"
// (non "message"): leggendo solo "message" l'utente vedeva sempre il messaggio generico.
function getApiErrorMessage(error: any): string | undefined {
  const data = error?.response?.data;
  if (typeof data?.message === "string" && data.message) {
    return data.message;
  }
  if (typeof data?.detail === "string" && data.detail) {
    return data.detail;
  }
  return undefined;
}

// Inizializzazione dell'app
async function initializeAuth() {
  // Usa sempre l'URL configurato (EXPO_PUBLIC_API_BASE_URL o default): prima veniva forzato
  // DEFAULT_BASE_URL, ignorando la variabile d'ambiente usata invece dalla chat testuale
  await AsyncStorage.setItem(STORAGE_KEYS.BASE_URL, API_BASE_URL);
  axios.defaults.baseURL = API_BASE_URL;
}

// Esegui l'inizializzazione
initializeAuth();

// Funzioni di utilità per AsyncStorage
async function getUserData() {
  try {
    const userData = await AsyncStorage.getItem(STORAGE_KEYS.USER_DATA);
    return userData ? JSON.parse(userData) : null;
  } catch (error) {
    console.error("Errore nel recupero dei dati utente:", error);
    return null;
  }
}

async function setUserData(data: any) {
  try {
    await AsyncStorage.setItem(STORAGE_KEYS.USER_DATA, JSON.stringify(data));
  } catch (error) {
    console.error("Errore nel salvataggio dei dati utente:", error);
  }
}

// Funzione per aggiornare i dati di autenticazione
async function updateAuthData(data: any) {
  try {
    if (data.bearerToken) {
      await AsyncStorage.setItem(STORAGE_KEYS.BEARER_TOKEN, data.bearerToken);
    }
    if (data.refreshToken) {
      await AsyncStorage.setItem(STORAGE_KEYS.REFRESH_TOKEN, data.refreshToken);
    }
    if (data.loginTime) {
      await AsyncStorage.setItem(STORAGE_KEYS.LOGIN_TIME, data.loginTime);
    }
    if (data.bearerDuration) {
      await AsyncStorage.setItem(
        STORAGE_KEYS.BEARER_DURATION,
        data.bearerDuration.toString()
      );
    }
    if (data.refreshDuration) {
      await AsyncStorage.setItem(
        STORAGE_KEYS.REFRESH_DURATION,
        data.refreshDuration.toString()
      );
    }
    if (data.username) {
      await AsyncStorage.setItem(STORAGE_KEYS.USER_NAME, data.username);
    }
    if (data.email) {
      await AsyncStorage.setItem(STORAGE_KEYS.USER_EMAIL, data.email);
    }
    if (data.utente_id) {
      await AsyncStorage.setItem(
        STORAGE_KEYS.USER_ID,
        data.utente_id.toString()
      );
    }
    // SECURITY: Non salvare mai la password in chiaro in AsyncStorage

    // Aggiorna anche i dati utente aggregati
    const userData = (await getUserData()) || {};
    const updatedUserData = { ...userData, ...data };
    await setUserData(updatedUserData);
  } catch (error) {
    console.error(
      "Errore durante l'aggiornamento dei dati di autenticazione:",
      error
    );
  }
}

/**
 * Esegue il login dell'utente
 *
 * @param {string} username - L'email o username dell'utente
 * @param {string} password - La password dell'utente
 * @returns {Promise<Object>} - Un oggetto che contiene lo stato del login e i token
 */
async function login(username: any, password: any) {
  try {
    // Pulisci i token esistenti prima del nuovo login per evitare interferenze
    await AsyncStorage.multiRemove([
      STORAGE_KEYS.BEARER_TOKEN,
      STORAGE_KEYS.REFRESH_TOKEN,
    ]);
    console.log("🧹 Token precedenti rimossi prima del nuovo login");

    // Prima controlla se l'email è verificata (assumendo che username sia l'email o che l'API accetti username)
    // Se username non è email, dobbiamo fare una call separata o modificare l'API
    // Per ora procediamo con il login normale e controlliamo dopo

    // Esegui la richiesta di login e gestisci gli errori
    const response = await axios.post(
      API_ENDPOINTS.SIGNIN,
      {
        username: username,
        password: password,
      },
      {
        headers: {
          "Content-Type": "application/json",
        },
      }
    );

    // Estrai i dati dalla risposta
    const {
      bearer_token,
      refresh_token,
      bearer_duration,
      refresh_duration,
      email,
    } = response.data;

    // Se abbiamo l'email nella risposta, controlla lo stato di verifica
    if (email) {
      try {
        const verificationResult = await checkEmailVerificationStatus(email);

        if (verificationResult.success && !verificationResult.isVerified) {
          return {
            success: false,
            message:
              "Email non verificata. Verifica la tua email prima di effettuare il login.",
            requiresEmailVerification: true,
            email: email,
            username: username,
          };
        }
      } catch (verificationError) {
        console.warn(
          "⚠️ Errore nel controllo verifica email durante il login:",
          verificationError
        );
        // Continua con il login normale se il controllo fallisce
      }
    }

    // Calcola le date di scadenza
    const currentTime = dayjs();
    const tokenExpiration = bearer_duration
      ? currentTime.add(parseInt(bearer_duration), "second")
      : null;
    const refreshTokenExpiration = refresh_duration
      ? currentTime.add(parseInt(refresh_duration), "second")
      : null;

    // Aggiorna i dati dell'utente
    await updateAuthData({
      bearerToken: bearer_token,
      refreshToken: refresh_token,
      loginTime: currentTime.format(),
      bearerDuration: bearer_duration,
      refreshDuration: refresh_duration,
      username: username,
      // SECURITY: password rimossa - non salvare mai in chiaro in AsyncStorage
    });

    return {
      success: true,
      bearerToken: bearer_token,
      refreshToken: refresh_token,
      tokenExpiration: tokenExpiration?.format(),
      refreshTokenExpiration: refreshTokenExpiration?.format(),
      message: "Login effettuato con successo",
    };
  } catch (error: any) {
    return {
      success: false,
      message: getApiErrorMessage(error) || "Errore durante il login",
      error: error,
    };
  }
}

/**
 * Registra un nuovo utente
 *
 * @param {string} username - Il nome utente desiderato
 * @param {string} email - L'email dell'utente
 * @param {string} password - La password dell'utente
 * @returns {Promise<Object>} - Un oggetto che contiene lo stato della registrazione
 */
async function register(username: string, email: string, password: string) {
  try {
    // Esegui la richiesta di registrazione
    const response = await axios.post(
      API_ENDPOINTS.SIGNUP,
      {
        name: username,
        email: email,
        password: password,
      },
      {
        headers: {
          "Content-Type": "application/json",
        },
      }
    );

    // Estrai i dati dalla risposta
    const { user_id } = response.data;

    // Salva dati limitati dell'utente
    // await updateAuthData({
    //   username: username,
    //   email: email,
    //   utente_id: utente_id
    // });

    return {
      success: true,
      utente_id: user_id,
      message:
        "Registrazione effettuata con successo. Ti abbiamo inviato un'email di verifica.",
      emailSent: true,
    };
  } catch (error: any) {
    console.error("❌ Errore durante la registrazione:", error.message);
    if (error.response) {
      console.error("Dettagli errore:", error.response.data);
      console.error("Status code:", error.response.status);
    }

    return {
      success: false,
      message:
        getApiErrorMessage(error) || "Errore durante la registrazione",
      statusCode: error.response?.status,
      error: error,
      emailSent: false,
    };
  }
}

/**
 * Checks if the authentication tokens have expired based on their duration and login time.
 *
 * @returns {Promise<Object>} An object with the following properties:
 *   @property {boolean} isAuthenticated - True if the access token has not expired.
 *   @property {boolean} canRefresh - True if the refresh token has not expired.
 *   @property {boolean} tokenExpired - True if the access token is expired.
 *   @property {boolean} refreshTokenExpired - True if the refresh token is expired.
 *   @property {number} timeSinceLogin - Seconds elapsed since login.
 *   @property {number} timeUntilExpiration - Seconds remaining until token expiration.
 *   @property {number} timeUntilRefreshExpiration - Seconds remaining until refresh token expiration.
 */
async function check_login() {
  try {
    const loginTime = await AsyncStorage.getItem(STORAGE_KEYS.LOGIN_TIME);
    const bearerDuration = await AsyncStorage.getItem(
      STORAGE_KEYS.BEARER_DURATION
    );
    const refreshDuration = await AsyncStorage.getItem(
      STORAGE_KEYS.REFRESH_DURATION
    );

    // Verifica se i parametri necessari sono presenti
    if (!loginTime) {
      return {
        isAuthenticated: false,
        canRefresh: false,
        tokenExpired: true,
        refreshTokenExpired: true,
        timeSinceLogin: 0,
        timeUntilExpiration: 0,
        timeUntilRefreshExpiration: 0,
      };
    }

    // Converti loginTime in oggetto dayjs
    const loginTimeObj = dayjs(loginTime);
    const currentTime = dayjs();

    // Calcola il tempo trascorso dal login in secondi
    const secondsSinceLogin = currentTime.diff(loginTimeObj, "second");

    // Converti le durate in secondi
    const bearerDurationSeconds = bearerDuration
      ? parseInt(bearerDuration, 10)
      : 0;
    const refreshDurationSeconds = refreshDuration
      ? parseInt(refreshDuration, 10)
      : 0;

    // Calcola il tempo rimanente prima della scadenza
    const timeUntilExpiration = bearerDurationSeconds - secondsSinceLogin;
    const timeUntilRefreshExpiration =
      refreshDurationSeconds - secondsSinceLogin;

    // Determina se i token sono scaduti
    const isTokenExpired = timeUntilExpiration <= 0;
    const isRefreshTokenExpired = timeUntilRefreshExpiration <= 0;

    // Aggiorna il risultato con lo stato dei token
    return {
      isAuthenticated: !isTokenExpired,
      canRefresh: !isRefreshTokenExpired,
      tokenExpired: isTokenExpired,
      refreshTokenExpired: isRefreshTokenExpired,
      timeSinceLogin: secondsSinceLogin,
      timeUntilExpiration: Math.max(0, timeUntilExpiration),
      timeUntilRefreshExpiration: Math.max(0, timeUntilRefreshExpiration),
      loginTime: loginTimeObj.format(),
      currentTime: currentTime.format(),
    };
  } catch {
    return {
      isAuthenticated: false,
      canRefresh: false,
      tokenExpired: true,
      refreshTokenExpired: true,
      timeSinceLogin: 0,
      timeUntilExpiration: 0,
      timeUntilRefreshExpiration: 0,
    };
  }
}

// Il token si rinnova un po' prima della scadenza: una richiesta, uno stream
// della chat o una connessione vocale partiti a pochi secondi dalla scadenza
// arriverebbero al server con un token già scaduto.
const TOKEN_REFRESH_MARGIN_SECONDS = 60;

type RefreshResult = Awaited<ReturnType<typeof performTokenRefresh>>;

// Refresh in corso, condiviso da chi lo chiede nel frattempo: all'avvio o al
// ritorno in primo piano molte richieste partono insieme e ognuna faceva il
// proprio refresh.
let refreshInFlight: Promise<RefreshResult> | null = null;

/**
 * Rinnova il token di accesso utilizzando il refresh token.
 * Le chiamate concorrenti condividono la stessa richiesta al server.
 *
 * @returns {Promise<Object>} - Un oggetto che contiene lo stato dell'operazione e i nuovi token
 */
function refreshToken(): Promise<RefreshResult> {
  if (!refreshInFlight) {
    refreshInFlight = performTokenRefresh().finally(() => {
      refreshInFlight = null;
    });
  }
  return refreshInFlight;
}

async function performTokenRefresh() {
  try {
    const refreshToken = await AsyncStorage.getItem(STORAGE_KEYS.REFRESH_TOKEN);

    // Verifica se è disponibile un refresh token
    if (!refreshToken) {
      return {
        success: false,
        message: "Nessun refresh token disponibile",
      };
    }

    // Esegui la richiesta di refresh
    const response = await axios.post(
      API_ENDPOINTS.REFRESH,
      {
        refresh_token: refreshToken,
      },
      {
        headers: {
          "Content-Type": "application/json",
        },
      }
    );

    // Estrai i dati dalla risposta
    const { bearer_token, refresh_token, bearerDuration, refreshDuration } =
      response.data;

    // Calcola le date di scadenza
    const currentTime = dayjs();
    const tokenExpiration = bearerDuration
      ? currentTime.add(parseInt(bearerDuration), "second")
      : null;
    const refreshTokenExpiration = refreshDuration
      ? currentTime.add(parseInt(refreshDuration), "second")
      : null;

    // Aggiorna i dati dell'utente
    await updateAuthData({
      bearerToken: bearer_token,
      refreshToken: refresh_token || refreshToken, // Mantieni il vecchio refresh token se non ne viene fornito uno nuovo
      loginTime: currentTime.format(),
      bearerDuration: bearerDuration,
      refreshDuration: refreshDuration,
    });

    return {
      success: true,
      bearerToken: bearer_token,
      refreshToken: refresh_token,
      tokenExpiration: tokenExpiration?.format(),
      refreshTokenExpiration: refreshTokenExpiration?.format(),
      message: "Token rinnovato con successo",
    };
  } catch (error: any) {
    // Se il refresh token è scaduto o non funziona, esegui il logout
    if (error.response?.status === 401) {
      await logout();
    }

    return {
      success: false,
      message:
        getApiErrorMessage(error) || "Errore durante il refresh del token",
      error: error,
    };
  }
}

/**
 * Carica tutti i dati salvati da AsyncStorage
 */
async function loadStoredData() {
  try {
    // L'URL del backend è quello configurato a build-time (non quello eventualmente
    // salvato da una versione precedente dell'app)
    axios.defaults.baseURL = API_BASE_URL;

    // Verificare se ci sono dati di autenticazione salvati
    const userData = await getUserData();
    return userData !== null;
  } catch {
    return false;
  }
}

/**
 * Esegue il logout dell'utente rimuovendo tutti i dati di autenticazione
 */
// Preferenze del dispositivo, non dell'account: restano dopo il logout
// (altrimenti si rivedono carosello di benvenuto e richiesta notifiche).
const DEVICE_STORAGE_KEYS: string[] = [
  STORAGE_KEYS.BASE_URL,
  STORAGE_KEYS.WELCOME_CAROUSEL_COMPLETED,
  STORAGE_KEYS.NOTIFICATION_PERMISSION_ASKED,
];

async function logout() {
  try {
    const accountKeys = Object.values(STORAGE_KEYS).filter(key => !DEVICE_STORAGE_KEYS.includes(key));
    await AsyncStorage.multiRemove(accountKeys);
    // Rimuovi anche task, categorie e modifiche offline dell'utente: altrimenti chi accede
    // con un altro account sullo stesso dispositivo vedrebbe i dati precedenti (serviti dalla
    // cache) e le modifiche offline in coda verrebbero inviate sul nuovo account
    try {
      const { default: TaskCacheService } = await import("./TaskCacheService");
      await TaskCacheService.getInstance().clearCache();
    } catch (cacheError) {
      console.error("Errore nella pulizia della cache al logout:", cacheError);
    }
    return { success: true, message: "Logout effettuato con successo" };
  } catch (error) {
    console.error("Errore durante il logout:", error);
    return { success: false, message: "Errore durante il logout" };
  }
}

/**
 * Restituisce un token di accesso valido, rinnovandolo se è scaduto o se
 * scade entro TOKEN_REFRESH_MARGIN_SECONDS.
 */
export async function getValidToken(): Promise<string | null> {
  try {
    const loginStatus = await check_login();
    const bearerToken = await AsyncStorage.getItem(STORAGE_KEYS.BEARER_TOKEN);
    const stillValid = !!bearerToken && loginStatus.isAuthenticated;

    if (stillValid && loginStatus.timeUntilExpiration > TOKEN_REFRESH_MARGIN_SECONDS) {
      return bearerToken;
    }

    const refreshResult = await refreshToken();
    if (refreshResult.success && refreshResult.bearerToken) {
      return refreshResult.bearerToken;
    }

    // Refresh non riuscito (es. rete assente) con un token che vale ancora per
    // pochi secondi: meglio usarlo, a meno che il refresh rifiutato non abbia
    // chiuso la sessione
    if (stillValid && (await AsyncStorage.getItem(STORAGE_KEYS.BEARER_TOKEN)) === bearerToken) {
      return bearerToken;
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * Controlla l'autenticazione e tenta automaticamente il refresh del token se necessario
 * Questa funzione è utile per essere chiamata all'avvio dell'app o quando si accede a risorse protette
 *
 * @returns {Promise<Object>} Un oggetto che indica se l'utente è autenticato dopo eventuali tentativi di refresh
 */
let legacyPasswordPurged = false;

async function checkAndRefreshAuth(): Promise<{
  isAuthenticated: boolean;
  message: string;
  needsLogin: boolean;
}> {
  if (!legacyPasswordPurged) {
    // Versioni precedenti salvavano la password in chiaro: non serve e non deve restare sul dispositivo
    legacyPasswordPurged = true;
    AsyncStorage.removeItem(STORAGE_KEYS.USER_PASSWORD).catch(() => undefined);
  }
  try {
    const authStatus = await check_login();

    // Se l'utente è già autenticato, restituisci true
    if (authStatus.isAuthenticated) {
      return {
        isAuthenticated: true,
        message: "Utente già autenticato",
        needsLogin: false,
      };
    }

    // Se il bearer token è scaduto ma il refresh token è ancora valido
    if (authStatus.canRefresh && !authStatus.refreshTokenExpired) {
      console.log("Bearer token scaduto, tentativo di refresh automatico...");

      const refreshResult = await refreshToken();

      if (refreshResult.success) {
        console.log("Token aggiornato con successo tramite refresh");
        return {
          isAuthenticated: true,
          message: "Token aggiornato con successo",
          needsLogin: false,
        };
      } else {
        console.log("Refresh token fallito");
        return {
          isAuthenticated: false,
          message: "Refresh token scaduto o non valido",
          needsLogin: true,
        };
      }
    }

    // Se entrambi i token sono scaduti
    return {
      isAuthenticated: false,
      message: "Sessione scaduta, è necessario effettuare nuovamente il login",
      needsLogin: true,
    };
  } catch (error) {
    console.error("Errore nel controllo autenticazione:", error);
    return {
      isAuthenticated: false,
      message: "Errore nel controllo autenticazione",
      needsLogin: true,
    };
  }
}

/**
 * Invia un'email di verifica all'utente
 *
 * @param {string} email - L'email dell'utente da verificare
 * @param {string} emailType - Il tipo di email da inviare ("email_verification", "welcome", "password_reset", etc.)
 * @returns {Promise<Object>} - Un oggetto che contiene lo stato dell'invio
 */
async function sendVerificationEmail(
  email: string,
  emailType: string = "email_verification"
) {
  try {
    const response = await axios.post(
      API_ENDPOINTS.SEND_VERIFICATION,
      {
        recipient_email: email,
        email_type: emailType,
      },
      {
        headers: {
          "Content-Type": "application/json",
        },
      }
    );

    return {
      success: true,
      message: "Email di verifica inviata con successo",
      data: response.data,
    };
  } catch (error: any) {
    console.error(
      "❌ Errore durante l'invio dell'email di verifica:",
      error.message
    );
    if (error.response) {
      console.error("Dettagli errore:", error.response.data);
      console.error("Status code:", error.response.status);
    }

    return {
      success: false,
      message:
        getApiErrorMessage(error) ||
        "Errore durante l'invio dell'email di verifica",
      statusCode: error.response?.status,
      error: error,
    };
  }
}

/**
 * Verifica lo stato di verifica dell'email dell'utente
 *
 * @param {string} email - L'email dell'utente da verificare
 * @returns {Promise<Object>} - Un oggetto che contiene lo stato della verifica
 */
async function checkEmailVerificationStatus(email: string) {
  try {
    const response = await axios.get(
      `${API_ENDPOINTS.VERIFICATION_STATUS}?email=${encodeURIComponent(email)}`,
      {
        headers: {
          "Content-Type": "application/json",
        },
      }
    );

    return {
      success: true,
      isVerified: response.data.is_verified,
      message:
        response.data.message || "Stato verifica recuperato con successo",
      data: response.data,
    };
  } catch (error: any) {
    console.error(
      "❌ Errore durante il controllo dello stato di verifica:",
      error.message
    );
    if (error.response) {
      console.error("Dettagli errore:", error.response.data);
      console.error("Status code:", error.response.status);
    }

    return {
      success: false,
      isVerified: false,
      message:
        getApiErrorMessage(error) ||
        "Errore durante il controllo dello stato di verifica",
      statusCode: error.response?.status,
      error: error,
    };
  }
}

/**
 * Verifica la disponibilità di username ed email prima della registrazione
 *
 * @param {string} username - Lo username da verificare
 * @param {string} email - L'email da verificare
 * @returns {Promise<Object>} - Un oggetto che contiene la disponibilità di username ed email
 */
async function checkAvailability(username: string, email: string) {
  try {
    const response = await axios.post(
      API_ENDPOINTS.CHECK_AVAILABILITY,
      {
        name: username,
        email: email,
      },
      {
        headers: {
          "Content-Type": "application/json",
        },
      }
    );

    return {
      success: true,
      nameAvailable: response.data.name_available,
      emailAvailable: response.data.email_available,
      data: response.data,
    };
  } catch (error: any) {
    console.error(
      "❌ Errore durante il controllo della disponibilità:",
      error.message
    );
    if (error.response) {
      console.error("Dettagli errore:", error.response.data);
      console.error("Status code:", error.response.status);
    }

    return {
      success: false,
      nameAvailable: false,
      emailAvailable: false,
      message:
        getApiErrorMessage(error) ||
        "Errore durante il controllo della disponibilità",
      statusCode: error.response?.status,
      error: error,
    };
  }
}

/**
 * Cambia la password dell'utente autenticato
 *
 * @param {string} oldPassword - La password attuale dell'utente
 * @param {string} newPassword - La nuova password desiderata
 * @returns {Promise<Object>} - Un oggetto che contiene lo stato dell'operazione
 */
async function changePassword(oldPassword: string, newPassword: string) {
  try {
    const token = await getValidToken();
    if (!token) {
      return {
        success: false,
        message: "Token di autenticazione non valido",
      };
    }

    const response = await axios.put(
      API_ENDPOINTS.CHANGE_PASSWORD,
      {
        old_password: oldPassword,
        new_password: newPassword,
      },
      {
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
        },
      }
    );

    // SECURITY: Non salvare la password in chiaro in AsyncStorage

    return {
      success: true,
      message: response.data.message || "Password aggiornata con successo",
    };
  } catch (error: any) {
    console.error("❌ Errore durante il cambio password:", error.message);
    if (error.response) {
      console.error("Dettagli errore:", error.response.data);
      console.error("Status code:", error.response.status);
    }

    return {
      success: false,
      message:
        getApiErrorMessage(error) || "Errore durante il cambio password",
      statusCode: error.response?.status,
      error: error,
    };
  }
}

/**
 * Cambia l'email dell'utente autenticato
 *
 * @param {string} newEmail - La nuova email desiderata
 * @param {string} password - La password attuale per conferma
 * @returns {Promise<Object>} - Un oggetto che contiene lo stato dell'operazione
 */
async function changeEmail(newEmail: string, password: string) {
  try {
    const token = await getValidToken();
    if (!token) {
      return {
        success: false,
        message: "Token di autenticazione non valido",
      };
    }

    const response = await axios.put(
      API_ENDPOINTS.CHANGE_EMAIL,
      {
        new_email: newEmail,
        password: password,
      },
      {
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
        },
      }
    );

    // Aggiorna l'email salvata in AsyncStorage
    await AsyncStorage.setItem(STORAGE_KEYS.USER_EMAIL, newEmail);

    return {
      success: true,
      message: response.data.message || "Email aggiornata con successo",
    };
  } catch (error: any) {
    console.error("❌ Errore durante il cambio email:", error.message);
    if (error.response) {
      console.error("Dettagli errore:", error.response.data);
      console.error("Status code:", error.response.status);
    }

    return {
      success: false,
      message:
        getApiErrorMessage(error) || "Errore durante il cambio email",
      statusCode: error.response?.status,
      error: error,
    };
  }
}

/**
 * Cambia l'username dell'utente autenticato
 *
 * @param {string} newUsername - Il nuovo username desiderato
 * @returns {Promise<Object>} - Un oggetto che contiene lo stato dell'operazione
 */
async function changeUsername(newUsername: string) {
  try {
    const token = await getValidToken();
    if (!token) {
      return {
        success: false,
        message: "Token di autenticazione non valido",
      };
    }

    const response = await axios.put(
      API_ENDPOINTS.CHANGE_USERNAME,
      {
        new_username: newUsername,
      },
      {
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
        },
      }
    );

    // Aggiorna i token e l'username salvati in AsyncStorage
    if (response.data.bearer_token && response.data.refresh_token) {
      await updateAuthData({
        bearerToken: response.data.bearer_token,
        refreshToken: response.data.refresh_token,
        username: newUsername,
        bearerDuration: response.data.bearerDuration,
        refreshDuration: response.data.refreshDuration,
        loginTime: dayjs().format()
      });
    } else {
      // Fallback: aggiorna solo l'username
      await AsyncStorage.setItem(STORAGE_KEYS.USER_NAME, newUsername);
    }

    return {
      success: true,
      message: response.data.message || "Username aggiornato con successo",
    };
  } catch (error: any) {
    console.error("❌ Errore durante il cambio username:", error.message);
    if (error.response) {
      console.error("Dettagli errore:", error.response.data);
      console.error("Status code:", error.response.status);
    }

    return {
      success: false,
      message:
        getApiErrorMessage(error) || "Errore durante il cambio username",
      statusCode: error.response?.status,
      error: error,
    };
  }
}

// Esporta le funzioni
export {
  login,
  register,
  check_login,
  refreshToken,
  loadStoredData,
  logout,
  initializeAuth,
  checkAndRefreshAuth,
  sendVerificationEmail,
  checkEmailVerificationStatus,
  checkAvailability,
  updateAuthData,
  changePassword,
  changeEmail,
  changeUsername,
};
