import React, { useEffect, useState } from 'react'
import { useNavigate, useSearchParams } from 'react-router-dom'
import { AlertCircle, RefreshCw } from 'lucide-react'

export const AuthCallback: React.FC = () => {
  const [searchParams] = useSearchParams()
  const navigate = useNavigate()
  const [error, setError] = useState<string | null>(null)
  const [details, setDetails] = useState<string | null>(null)

  useEffect(() => {
    const handleCallback = async () => {
      const code = searchParams.get('code')
      const state = searchParams.get('state')
      const errorParam = searchParams.get('error')
      const errorDesc = searchParams.get('error_description')

      if (errorParam) {
        setError(`OAuth Error: ${errorParam}`)
        setDetails(errorDesc || 'Access denied by user.')
        setTimeout(() => navigate('/settings?auth=error', { replace: true }), 4000)
        return
      }

      if (!code) {
        setError('Invalid Callback')
        setDetails('No authorization code was found in the URL.')
        setTimeout(() => navigate('/settings', { replace: true }), 3000)
        return
      }

      setDetails('Exchanging authorization code securely...')
      try {
        const redirectUri = import.meta.env.VITE_GOOGLE_REDIRECT_URI || `${window.location.origin}/auth/callback`

        // Secure exchange via Netlify Function (refresh token stored encrypted in HttpOnly cookie)
        const tokenRes = await fetch('/.netlify/functions/google-auth', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
          },
          credentials: 'include',
          body: JSON.stringify({
            action: 'exchange',
            code,
            state,
            redirect_uri: redirectUri,
          }),
        })

        if (!tokenRes.ok) {
          const errData = await tokenRes.json().catch(() => ({}))
          const rawErr = errData.error || `HTTP ${tokenRes.status}`
          console.error('Token exchange failed:', rawErr)
          throw new Error(rawErr)
        }

        const tokenData = await tokenRes.json()
        const { user } = tokenData
        // Access tokens are fetched on demand and kept in memory by the Drive provider.
        // Remove any legacy tokens left in browser storage by older versions.
        localStorage.removeItem('whiteboard_oauth_access_token')
        localStorage.removeItem('whiteboard_oauth_expires_at')
        localStorage.removeItem('whiteboard_oauth_refresh_token')

        if (user) {
          localStorage.setItem('whiteboard_oauth_user_email', user.email || '')
          localStorage.setItem('whiteboard_oauth_user_name', user.name || '')
          localStorage.setItem('whiteboard_oauth_user_picture', user.picture || '')
        }

        setDetails('Successfully connected! Redirecting...')
        setTimeout(() => navigate('/settings?auth=success', { replace: true }), 1500)
      } catch (err: unknown) {
        console.error('OAuth Callback handling failed:', err)
        const errMsg = err instanceof Error ? err.message : 'An error occurred during code-to-token exchange.'
        setError('Authentication Failed')
        setDetails(errMsg)
        setTimeout(() => navigate('/settings?auth=error', { replace: true }), 5000)
      }
    }

    handleCallback()
  }, [searchParams, navigate])

  return (
    <div className="flex-1 bg-gray-50 dark:bg-[#0b0f19] flex items-center justify-center p-6 text-center">
      <div className="max-w-md w-full bg-white dark:bg-[#0f172a] border border-gray-250 dark:border-gray-800 rounded-3xl p-8 shadow-sm flex flex-col items-center">
        {error ? (
          <>
            <div className="w-12 h-12 rounded-2xl bg-red-50 dark:bg-red-950/40 text-red-650 dark:text-red-400 flex items-center justify-center mb-4">
              <AlertCircle className="w-6 h-6 animate-bounce" />
            </div>
            <h3 className="text-xl font-bold text-gray-900 dark:text-white">{error}</h3>
            <p className="text-sm text-gray-550 dark:text-gray-400 mt-2 leading-relaxed">
              {details}
            </p>
          </>
        ) : (
          <>
            <div className="w-12 h-12 rounded-2xl bg-indigo-50 dark:bg-indigo-950/40 text-indigo-600 dark:text-indigo-400 flex items-center justify-center mb-4">
              <RefreshCw className="w-6 h-6 animate-spin" />
            </div>
            <h3 className="text-xl font-bold text-gray-900 dark:text-white">Connecting Google Account</h3>
            <p className="text-sm text-gray-550 dark:text-gray-400 mt-2 leading-relaxed">
              {details}
            </p>
          </>
        )}
      </div>
    </div>
  )
}
export default AuthCallback
