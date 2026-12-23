// In dev the Vite proxy forwards /socket.io to the local game server.
// On GitHub Pages there is no proxy, so point this at the deployed
// authoritative server via VITE_SOCKET_URL (see .github/workflows/pages.yml).
export const SOCKET_URL: string = import.meta.env?.VITE_SOCKET_URL || '/';
