/**
 * One Lens at a time in this browser: an open Lens leaves a heartbeat, so a second tab knows.
 * (What an explorer may use each month is counted by the server alone: services/monthly.ts.)
 * Storage can be blocked (private windows, strict settings): every read and write is wrapped, so a
 * blocked store only means no guard, never a Lens that won't open.
 */
const KEY = 'active_session_heartbeat';

export const RateLimitService = {
    pingSessionActive() {
        try { localStorage.setItem(KEY, Date.now().toString()); } catch { /* storage blocked */ }
    },
    /** A heartbeat in the last ten seconds means a Lens is open. */
    isSessionActive(): boolean {
        try {
            const heartbeat = localStorage.getItem(KEY);
            return !!heartbeat && Date.now() - parseInt(heartbeat, 10) < 10000;
        } catch { return false; }
    },
    clearSessionActive() {
        try { localStorage.removeItem(KEY); } catch { /* storage blocked */ }
    }
};
