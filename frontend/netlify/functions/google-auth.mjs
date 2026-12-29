import crypto from 'node:crypto'

const COOKIE_NAME = 'mosaic_oauth_session'
const SESSION_MAX_AGE_SECONDS = 30 * 24 * 3600 // 30 days

function getEncryptionKey() {
  const secret = process.env.TOKEN_ENCRYPTION_KEY
  if (!secret || secret.length < 32) throw new Error('TOKEN_ENCRYPTION_KEY must contain at least 32 characters.')
  return crypto.createHash('sha256').update(`mosaic-token:${secret}`).digest()
}

function getSessionHmacKey() {
  const secret = process.env.SESSION_SECRET
  if (!secret || secret.length < 32) throw new Error('SESSION_SECRET must contain at least 32 characters.')
  return crypto.createHash('sha256').update(`mosaic-session:${secret}`).digest()
}

function secretsConfigured() {
  return Boolean(
    process.env.TOKEN_ENCRYPTION_KEY && process.env.TOKEN_ENCRYPTION_KEY.length >= 32 &&
    process.env.SESSION_SECRET && process.env.SESSION_SECRET.length >= 32 &&
    process.env.TOKEN_ENCRYPTION_KEY !== process.env.SESSION_SECRET
  )
}

export function encryptSession(data) {
  const key = getEncryptionKey()
  const iv = crypto.randomBytes(12)
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv)

  const plaintext = JSON.stringify(data)
  let ciphertext = cipher.update(plaintext, 'utf8', 'base64')
  ciphertext += cipher.final('base64')
  const authTag = cipher.getAuthTag().toString('base64')

  const payload = `${iv.toString('base64')}:${authTag}:${ciphertext}`
  const hmac = crypto.createHmac('sha256', getSessionHmacKey()).update(payload).digest('base64url')
  return `${payload}.${hmac}`
}

export function decryptSession(sessionCookie) {
  if (!sessionCookie || typeof sessionCookie !== 'string') return null

  const parts = sessionCookie.split('.')
  if (parts.length !== 2) return null
  const [payload, hmac] = parts

  try {
    const expectedHmac = crypto.createHmac('sha256', getSessionHmacKey()).update(payload).digest('base64url')
    if (
      hmac.length !== expectedHmac.length ||
      !crypto.timingSafeEqual(Buffer.from(hmac), Buffer.from(expectedHmac))
    ) {
      return null
    }

    const [ivB64, tagB64, cipherB64] = payload.split(':')
    if (!ivB64 || !tagB64 || !cipherB64) return null

    const key = getEncryptionKey()
    const iv = Buffer.from(ivB64, 'base64')
    const authTag = Buffer.from(tagB64, 'base64')
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv)
    decipher.setAuthTag(authTag)

    let decrypted = decipher.update(cipherB64, 'base64', 'utf8')
    decrypted += decipher.final('utf8')

    return JSON.parse(decrypted)
  } catch (e) {
    console.warn('Failed to decrypt session cookie:', e.message)
    return null
  }
}

function parseCookies(event) {
  const cookieHeader = event.headers?.cookie || event.headers?.Cookie || ''
  const cookies = {}
  cookieHeader.split(';').forEach((part) => {
    const [key, ...val] = part.trim().split('=')
    if (key) {
      try {
        cookies[key.trim()] = decodeURIComponent(val.join('='))
      } catch {
        cookies[key.trim()] = val.join('=')
      }
    }
  })
  return cookies
}

function getSession(event) {
  const cookies = parseCookies(event)
  const rawSession = cookies[COOKIE_NAME]
  if (!rawSession) return null
  return decryptSession(rawSession)
}

function getSecureFlag(event) {
  const proto = event.headers?.['x-forwarded-proto'] || event.headers?.['X-Forwarded-Proto']
  const isHttps = proto === 'https'
  const isProdContext =
    process.env.CONTEXT === 'production' ||
    process.env.CONTEXT === 'deploy-preview' ||
    process.env.NODE_ENV === 'production'
  return isHttps || isProdContext ? '; Secure' : ''
}

function serializeSessionCookie(encryptedValue, event) {
  const secure = getSecureFlag(event)
  return `${COOKIE_NAME}=${encodeURIComponent(
    encryptedValue
  )}; Path=/; HttpOnly; SameSite=Lax${secure}; Max-Age=${SESSION_MAX_AGE_SECONDS}`
}

function clearSessionCookie(event) {
  const secure = getSecureFlag(event)
  return `${COOKIE_NAME}=; Path=/; HttpOnly; SameSite=Lax${secure}; Max-Age=0; Expires=Thu, 01 Jan 1970 00:00:00 GMT`
}

function json(statusCode, body, cookie = null, origin = null) {
  const headers = {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store, no-cache, must-revalidate',
  }

  if (origin) {
    headers['Access-Control-Allow-Origin'] = origin
    headers['Access-Control-Allow-Credentials'] = 'true'
  }

  if (cookie) {
    headers['Set-Cookie'] = cookie
  }

  return {
    statusCode,
    headers,
    multiValueHeaders: cookie ? { 'Set-Cookie': [cookie] } : undefined,
    body: JSON.stringify(body),
  }
}

export const handler = async (event) => {
  const origin = event.headers?.origin || event.headers?.Origin || null

  // All browser mutations and session reads are same-origin JSON POSTs.
  if (event.httpMethod !== 'POST' && event.httpMethod !== 'OPTIONS') {
    return json(405, { error: 'Method not allowed.' })
  }

  const requestHost = event.headers?.['x-forwarded-host'] || event.headers?.['X-Forwarded-Host'] || event.headers?.host || event.headers?.Host
  if (event.httpMethod === 'POST' || event.httpMethod === 'OPTIONS') {
    if (!origin || !requestHost) return json(403, { error: 'A same-origin request is required.' })
    try {
      const parsedOrigin = new URL(origin)
      if (parsedOrigin.host !== requestHost || !['https:', 'http:'].includes(parsedOrigin.protocol)) {
        return json(403, { error: 'Cross-origin requests are not allowed.' })
      }
    } catch {
      return json(403, { error: 'Invalid request origin.' })
    }
    if (event.httpMethod === 'POST') {
      const contentType = event.headers?.['content-type'] || event.headers?.['Content-Type'] || ''
      if (!contentType.toLowerCase().startsWith('application/json')) {
        return json(415, { error: 'Content-Type must be application/json.' }, null, origin)
      }
      if ((event.body || '').length > 8192) return json(413, { error: 'Request is too large.' }, null, origin)
    }
  }

  if (event.httpMethod === 'OPTIONS') {
    return {
      statusCode: 204,
      headers: {
        ...(origin ? { 'Access-Control-Allow-Origin': origin } : {}),
        'Access-Control-Allow-Headers': 'Content-Type',
        'Access-Control-Allow-Methods': 'POST, OPTIONS',
        'Access-Control-Allow-Credentials': 'true',
      },
      body: '',
    }
  }

  let action = event.queryStringParameters?.action
  let requestBody = {}

  if (event.body) {
    try {
      requestBody = JSON.parse(event.body)
      if (!action && requestBody.action) {
        action = requestBody.action
      }
    } catch {
      return json(400, { error: 'Malformed JSON payload.' }, null, origin)
    }
  }

  // Fallback if action is in the URL path (e.g. /api/auth/google/exchange)
  if (!action && event.path) {
    const segments = event.path.split('/')
    const lastSegment = segments[segments.length - 1]
    if (['start', 'exchange', 'refresh', 'session', 'logout'].includes(lastSegment)) {
      action = lastSegment
    }
  }

  const clientId = process.env.GOOGLE_CLIENT_ID
  const clientSecret = process.env.GOOGLE_CLIENT_SECRET
  const configuredRedirectUri = process.env.GOOGLE_REDIRECT_URI || process.env.VITE_GOOGLE_REDIRECT_URI

  try {
    if (!secretsConfigured()) {
      return json(500, {
        error: 'Google OAuth session protection is not configured. Set distinct TOKEN_ENCRYPTION_KEY and SESSION_SECRET values (at least 32 characters each) in Netlify.',
      }, null, origin)
    }

    if (action === 'start') {
      if (event.httpMethod !== 'POST') return json(405, { error: 'Method not allowed for OAuth start.' }, null, origin)
      const session = getSession(event) || {}
      session.oauthState = crypto.randomBytes(32).toString('base64url')
      session.oauthStateIssuedAt = Date.now()
      return json(200, { state: session.oauthState }, serializeSessionCookie(encryptSession(session), event), origin)
    }

    // -------------------------------------------------------------
    // ACTION: EXCHANGE (Authorization Code -> Tokens)
    // -------------------------------------------------------------
    if (action === 'exchange') {
      if (event.httpMethod !== 'POST') {
        return json(405, { error: 'Method not allowed for exchange.' }, null, origin)
      }

      if (!clientId || !clientSecret) {
        return json(
          500,
          {
            error:
              'Google OAuth is not configured on the server. Please set GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET in Netlify environment variables.',
          },
          null,
          origin
        )
      }

      const code = requestBody.code || event.queryStringParameters?.code
      const redirectUri = configuredRedirectUri
      const existingSession = getSession(event)
      const state = requestBody.state

      if (
        !state ||
        !existingSession?.oauthState ||
        state !== existingSession.oauthState ||
        Date.now() - existingSession.oauthStateIssuedAt > 10 * 60 * 1000
      ) {
        return json(400, { error: 'OAuth state is missing, expired, or invalid. Please start Google sign-in again.' }, null, origin)
      }

      if (!code) {
        return json(400, { error: 'Missing authorization code.' }, null, origin)
      }

      if (!redirectUri) {
        return json(500, { error: 'GOOGLE_REDIRECT_URI is not configured on the server.' }, null, origin)
      }

      const requestedRedirectUri = requestBody.redirect_uri || requestBody.redirectUri
      if (requestedRedirectUri && requestedRedirectUri !== redirectUri) {
        return json(400, { error: 'The OAuth redirect URI does not match GOOGLE_REDIRECT_URI.' }, null, origin)
      }

      const params = new URLSearchParams()
      params.append('code', code)
      params.append('client_id', clientId)
      params.append('client_secret', clientSecret)
      params.append('redirect_uri', redirectUri)
      params.append('grant_type', 'authorization_code')

      const tokenRes = await fetch('https://oauth2.googleapis.com/token', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: params.toString(),
      })

      const tokenData = await tokenRes.json().catch(() => ({}))

      if (!tokenRes.ok) {
        const errorDesc =
          tokenData.error_description || tokenData.error || `Token endpoint returned status ${tokenRes.status}`
        console.error('Google token exchange error:', tokenData)
        return json(
          tokenRes.status >= 400 && tokenRes.status < 500 ? tokenRes.status : 500,
          { error: `Google OAuth exchange failed: ${errorDesc}` },
          null,
          origin
        )
      }

      const { access_token, refresh_token, expires_in } = tokenData

      if (!access_token) {
        return json(500, { error: 'No access token received from Google.' }, null, origin)
      }

      // Retrieve user profile information using access token
      let userProfile = { email: '', name: '', picture: '' }
      try {
        const userRes = await fetch('https://www.googleapis.com/oauth2/v3/userinfo', {
          headers: { Authorization: `Bearer ${access_token}` },
        })
        if (userRes.ok) {
          const userData = await userRes.json()
          userProfile = {
            email: userData.email || '',
            name: userData.name || '',
            picture: userData.picture || '',
          }
        }
      } catch (e) {
        console.warn('Failed to retrieve user profile:', e.message)
      }

      // If no new refresh_token was returned (user already consented), retain existing session's token
      let finalRefreshToken = refresh_token
      if (!finalRefreshToken) {
        if (existingSession?.refreshToken) {
          finalRefreshToken = existingSession.refreshToken
        }
      }

      let cookieHeader = null
      if (finalRefreshToken) {
        const sessionPayload = {
          refreshToken: finalRefreshToken,
          email: userProfile.email,
          name: userProfile.name,
          picture: userProfile.picture,
          createdAt: Date.now(),
        }
        const encrypted = encryptSession(sessionPayload)
        cookieHeader = serializeSessionCookie(encrypted, event)
      } else {
        return json(500, { error: 'Google did not provide a persistent refresh token. Please reconnect and grant offline access.' }, null, origin)
      }

      // Never return refresh_token or client_secret to the client
      return json(
        200,
        {
          access_token,
          expires_in: expires_in || 3600,
          user: userProfile,
        },
        cookieHeader,
        origin
      )
    }

    // -------------------------------------------------------------
    // ACTION: REFRESH (Protected Refresh Token -> New Access Token)
    // -------------------------------------------------------------
    if (action === 'refresh') {
      if (event.httpMethod !== 'POST') {
        return json(405, { error: 'Method not allowed for refresh.' }, null, origin)
      }

      const session = getSession(event)
      if (!session || !session.refreshToken) {
        return json(
          401,
          { error: 'No active Google OAuth session or refresh token found. Please sign in.' },
          null,
          origin
        )
      }

      if (!clientId || !clientSecret) {
        return json(
          500,
          {
            error:
              'Server missing GOOGLE_CLIENT_ID or GOOGLE_CLIENT_SECRET in environment variables.',
          },
          null,
          origin
        )
      }

      const params = new URLSearchParams()
      params.append('client_id', clientId)
      params.append('client_secret', clientSecret)
      params.append('refresh_token', session.refreshToken)
      params.append('grant_type', 'refresh_token')

      const tokenRes = await fetch('https://oauth2.googleapis.com/token', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: params.toString(),
      })

      const tokenData = await tokenRes.json().catch(() => ({}))

      if (!tokenRes.ok) {
        console.error('Google token refresh error:', tokenData)
        if (tokenData.error === 'invalid_grant') {
          // Token has been revoked or expired on Google's side
          return json(
            401,
            { error: 'Google OAuth session has expired or been revoked. Please sign in again.' },
            clearSessionCookie(event),
            origin
          )
        }
        return json(
          tokenRes.status >= 400 && tokenRes.status < 500 ? tokenRes.status : 500,
          {
            error: `Google token refresh failed: ${
              tokenData.error_description || tokenData.error || tokenRes.statusText
            }`,
          },
          null,
          origin
        )
      }

      const { access_token, expires_in, refresh_token: rotatedRefreshToken } = tokenData
      if (!access_token) {
        return json(500, { error: 'No access token received from Google refresh.' }, null, origin)
      }

      let cookieHeader = null
      if (rotatedRefreshToken && rotatedRefreshToken !== session.refreshToken) {
        session.refreshToken = rotatedRefreshToken
        const encrypted = encryptSession(session)
        cookieHeader = serializeSessionCookie(encrypted, event)
      }

      return json(
        200,
        {
          access_token,
          expires_in: expires_in || 3600,
          user: {
            email: session.email || '',
            name: session.name || '',
            picture: session.picture || '',
          },
        },
        cookieHeader,
        origin
      )
    }

    // -------------------------------------------------------------
    // ACTION: SESSION (Check Active Server Session Status)
    // -------------------------------------------------------------
    if (action === 'session') {
      const session = getSession(event)
      if (!session || !session.refreshToken) {
        return json(200, { connected: false }, null, origin)
      }

      return json(
        200,
        {
          connected: true,
          user: {
            email: session.email || '',
            name: session.name || '',
            picture: session.picture || '',
          },
        },
        null,
        origin
      )
    }

    // -------------------------------------------------------------
    // ACTION: LOGOUT (Clear Protected Session Cookie & Revoke Token)
    // -------------------------------------------------------------
    if (action === 'logout') {
      const session = getSession(event)
      if (session?.refreshToken) {
        try {
          await fetch(
            `https://oauth2.googleapis.com/revoke?token=${encodeURIComponent(session.refreshToken)}`,
            {
              method: 'POST',
              headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
            }
          )
        } catch (e) {
          console.warn('Failed to revoke Google token on logout:', e.message)
        }
      }

      return json(200, { success: true }, clearSessionCookie(event), origin)
    }

    return json(400, { error: `Unknown action: ${action}` }, null, origin)
  } catch (error) {
    console.error('google-auth function error:', error)
    return json(500, { error: error.message || 'Internal server error.' }, null, origin)
  }
}
