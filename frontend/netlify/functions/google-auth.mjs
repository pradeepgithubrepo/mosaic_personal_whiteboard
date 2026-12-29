import crypto from 'node:crypto'

const COOKIE_NAME = 'mosaic_oauth_session'
const SESSION_MAX_AGE_SECONDS = 30 * 24 * 3600 // 30 days

function getEncryptionKey() {
  const secret =
    process.env.TOKEN_ENCRYPTION_KEY ||
    process.env.SESSION_SECRET ||
    'mosaic-default-fallback-token-encryption-key-must-be-configured'
  return crypto.createHash('sha256').update(secret).digest()
}

function getSessionHmacKey() {
  const secret =
    process.env.SESSION_SECRET ||
    process.env.TOKEN_ENCRYPTION_KEY ||
    'mosaic-default-fallback-session-secret-must-be-configured'
  return crypto.createHash('sha256').update(secret).digest()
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

  if (event.httpMethod === 'OPTIONS') {
    return {
      statusCode: 204,
      headers: {
        'Access-Control-Allow-Origin': origin || '*',
        'Access-Control-Allow-Headers': 'Content-Type, Authorization',
        'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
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
    if (['exchange', 'refresh', 'session', 'logout'].includes(lastSegment)) {
      action = lastSegment
    }
  }

  if (event.httpMethod === 'GET' && !action) {
    action = 'session'
  }

  const clientId = process.env.GOOGLE_CLIENT_ID || process.env.VITE_GOOGLE_CLIENT_ID
  const clientSecret = process.env.GOOGLE_CLIENT_SECRET
  const configuredRedirectUri = process.env.GOOGLE_REDIRECT_URI || process.env.VITE_GOOGLE_REDIRECT_URI

  try {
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
      const redirectUri =
        requestBody.redirect_uri ||
        requestBody.redirectUri ||
        event.queryStringParameters?.redirect_uri ||
        configuredRedirectUri

      if (!code) {
        return json(400, { error: 'Missing authorization code.' }, null, origin)
      }

      if (!redirectUri) {
        return json(400, { error: 'Missing redirect_uri.' }, null, origin)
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
        const existingSession = getSession(event)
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
        console.warn('Warning: Google did not return a refresh token during code exchange.')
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
