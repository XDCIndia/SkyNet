'use client';

import { useEffect, useRef, useState, useCallback } from 'react';

interface WebSocketMessage {
  type: 'metrics' | 'incidents' | 'peers' | 'health' | 'error' | 'ack' | 'auth_required' | 'auth_success';
  data: unknown;
  timestamp: string;
}

interface UseWebSocketReturn {
  metrics: unknown | null;
  incidents: unknown | null;
  peers: unknown | null;
  health: unknown | null;
  connected: boolean;
  error: string | null;
  send: (message: Record<string, unknown>) => void;
  subscribe: (channels: string[]) => void;
}

const WS_URL = process.env.NEXT_PUBLIC_WS_URL || 'ws://localhost:3006';
const RECONNECT_BASE_DELAY = 1000;
const RECONNECT_MAX_DELAY = 30000;

/**
 * Get authentication token for WebSocket connection.
 * 
 * Priority:
 * 1. localStorage 'skynet_api_key' (set by operator or previous session)
 * 2. sessionStorage 'skynet_api_key' (set during current session)
 * 3. Environment variable (dev only)
 * 
 * The token is passed as a URL query parameter to avoid sending
 * an additional auth message after connection.
 */
function getAuthToken(): string | null {
  if (typeof window === 'undefined') return null;
  
  // Check localStorage first (persistent across sessions)
  const localKey = localStorage.getItem('skynet_api_key');
  if (localKey) return localKey;
  
  // Check sessionStorage (current session only)
  const sessionKey = sessionStorage.getItem('skynet_api_key');
  if (sessionKey) return sessionKey;
  
  // Dev fallback: check if there's a token in the URL or env
  // In production, this should always be set by the auth flow
  return null;
}

/**
 * Build WebSocket URL with authentication token.
 * The token is passed as a query parameter for immediate validation
 * during the handshake, avoiding an extra round-trip.
 */
function buildWebSocketUrl(baseUrl: string, token: string | null): string {
  const url = new URL(baseUrl);
  
  if (token) {
    url.searchParams.set('token', token);
  }
  
  // Add a client ID for debugging and rate limiting
  const clientId = getClientId();
  url.searchParams.set('client_id', clientId);
  
  return url.toString();
}

/**
 * Get or generate a stable client ID for this browser session.
 */
function getClientId(): string {
  if (typeof window === 'undefined') return 'server';
  
  let clientId = sessionStorage.getItem('skynet_client_id');
  if (!clientId) {
    clientId = `web-${Date.now()}-${Math.random().toString(36).slice(2, 9)}`;
    sessionStorage.setItem('skynet_client_id', clientId);
  }
  return clientId;
}

export function useWebSocket(): UseWebSocketReturn {
  const ws = useRef<WebSocket | null>(null);
  const reconnectAttempts = useRef(0);
  const reconnectTimeout = useRef<NodeJS.Timeout | null>(null);
  const authToken = useRef<string | null>(null);
  
  const [connected, setConnected] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [metrics, setMetrics] = useState<unknown | null>(null);
  const [incidents, setIncidents] = useState<unknown | null>(null);
  const [peers, setPeers] = useState<unknown | null>(null);
  const [health, setHealth] = useState<unknown | null>(null);

  const connect = useCallback(() => {
    if (ws.current?.readyState === WebSocket.OPEN) return;

    try {
      // Get auth token at connection time
      authToken.current = getAuthToken();
      
      const wsUrl = buildWebSocketUrl(WS_URL, authToken.current);
      const socket = new WebSocket(wsUrl);
      ws.current = socket;

      socket.onopen = () => {
        console.log('[WebSocket] Connected');
        setConnected(true);
        setError(null);
        reconnectAttempts.current = 0;
        
        // Subscribe to default channels after connection
        // The server will reject if auth is required and token is invalid
        socket.send(JSON.stringify({
          type: 'subscribe',
          channels: ['metrics', 'incidents', 'peers', 'health']
        }));
      };

      socket.onmessage = (event) => {
        try {
          const message: WebSocketMessage = JSON.parse(event.data);
          
          switch (message.type) {
            case 'metrics':
              setMetrics(message.data);
              break;
            case 'incidents':
              setIncidents(message.data);
              break;
            case 'peers':
              setPeers(message.data);
              break;
            case 'health':
              setHealth(message.data);
              break;
            case 'error':
              console.error('[WebSocket] Server error:', message.data);
              setError(message.data as string);
              break;
            case 'auth_required':
              console.warn('[WebSocket] Authentication required');
              setError('Authentication required. Please log in.');
              break;
            case 'auth_success':
              console.log('[WebSocket] Authentication successful');
              break;
          }
        } catch (err) {
          console.error('[WebSocket] Failed to parse message:', err);
        }
      };

      socket.onerror = (err) => {
        console.error('[WebSocket] Error:', err);
        setError('WebSocket error');
      };

      socket.onclose = (event) => {
        console.log('[WebSocket] Disconnected', { code: event.code, reason: event.reason });
        setConnected(false);
        ws.current = null;

        // Don't reconnect on auth failure (4001)
        if (event.code === 4001) {
          setError('Authentication failed. Please check your API key.');
          return;
        }

        // Attempt reconnection with exponential backoff
        const delay = Math.min(
          RECONNECT_BASE_DELAY * Math.pow(2, reconnectAttempts.current),
          RECONNECT_MAX_DELAY
        );
        
        reconnectAttempts.current++;
        console.log(`[WebSocket] Reconnecting in ${delay}ms (attempt ${reconnectAttempts.current})`);
        
        reconnectTimeout.current = setTimeout(() => {
          connect();
        }, delay);
      };
    } catch (err) {
      console.error('[WebSocket] Failed to create connection:', err);
      setError('Failed to create WebSocket connection');
    }
  }, []);

  const send = useCallback((message: Record<string, unknown>) => {
    if (ws.current?.readyState === WebSocket.OPEN) {
      ws.current.send(JSON.stringify(message));
    } else {
      console.warn('[WebSocket] Cannot send, not connected');
    }
  }, []);

  const subscribe = useCallback((channels: string[]) => {
    send({ type: 'subscribe', channels });
  }, [send]);

  useEffect(() => {
    connect();

    return () => {
      if (reconnectTimeout.current) {
        clearTimeout(reconnectTimeout.current);
      }
      if (ws.current) {
        ws.current.close();
      }
    };
  }, [connect]);

  return {
    metrics,
    incidents,
    peers,
    health,
    connected,
    error,
    send,
    subscribe,
  };
}

/**
 * Store API key for WebSocket authentication.
 * Call this after successful login or when setting up the dashboard.
 */
export function setWebSocketAuthToken(token: string, persistent = false): void {
  if (typeof window === 'undefined') return;
  
  if (persistent) {
    localStorage.setItem('skynet_api_key', token);
  } else {
    sessionStorage.setItem('skynet_api_key', token);
  }
}

/**
 * Clear WebSocket authentication token.
 */
export function clearWebSocketAuthToken(): void {
  if (typeof window === 'undefined') return;
  
  localStorage.removeItem('skynet_api_key');
  sessionStorage.removeItem('skynet_api_key');
}

/**
 * Check if WebSocket authentication token is available.
 */
export function hasWebSocketAuthToken(): boolean {
  if (typeof window === 'undefined') return false;
  
  return !!localStorage.getItem('skynet_api_key') || 
         !!sessionStorage.getItem('skynet_api_key');
}
