/**
 * Push notifications.
 * - Web push via Firebase Cloud Messaging when VITE_FCM_VAPID_KEY is configured
 *   (tokens stored privately at users/{uid}/private/push; sent by functions/index.js).
 * - Fallback: system notifications while NatureGram is open in a background tab.
 */
import { doc, setDoc, arrayUnion, arrayRemove, serverTimestamp } from 'firebase/firestore';
import { auth, db } from '../firebaseConfig';
import { track } from './analytics';

const VAPID_KEY = (import.meta as any).env?.VITE_FCM_VAPID_KEY as string | undefined;
const PREF_KEY = 'naturegram_push_enabled';
/** This device's registered address, so it can be taken off the list again. */
const TOKEN_KEY = 'naturegram_push_token';
const readToken = () => { try { return localStorage.getItem(TOKEN_KEY) || ''; } catch { return ''; } };

export const pushSupported = () => typeof window !== 'undefined' && 'Notification' in window && 'serviceWorker' in navigator;
export const pushEnabled = () => {
  // The choice belongs to the explorer who made it ('1' is the older form, before it carried their id)
  try {
    const saved = localStorage.getItem(PREF_KEY);
    return pushSupported() && Notification.permission === 'granted' && !!saved && (saved === '1' || saved === auth.currentUser?.uid);
  } catch { return false; }
};

export const enablePush = async (): Promise<'granted' | 'denied' | 'unsupported'> => {
  if (!pushSupported()) return 'unsupported';
  const perm = await Notification.requestPermission();
  track('push_permission', { result: perm });
  if (perm !== 'granted') return 'denied';
  try { localStorage.setItem(PREF_KEY, auth.currentUser?.uid || '1'); } catch { /* ignore */ }
  await registerToken().catch(e => console.warn('Push token registration failed', e));
  return 'granted';
};

export const disablePush = async () => {
  try { localStorage.setItem(PREF_KEY, '0'); } catch { /* ignore */ }
  await releasePush();
};

/**
 * Stop pushes to this device for the signed-in explorer: when they turn them off, and before they log
 * out, so a shared phone never shows one explorer's news to the next.
 */
export const releasePush = async () => {
  const token = readToken();
  const user = auth.currentUser;
  if (!token || !user) return;
  try { localStorage.removeItem(TOKEN_KEY); } catch { /* ignore */ }
  const work = Promise.allSettled([
    setDoc(doc(db, 'users', user.uid, 'private', 'push'), { tokens: arrayRemove(token), updatedAt: serverTimestamp() }, { merge: true }),
    // Also ends the address itself, so nothing reaches this device even if the line above was offline
    import('firebase/messaging').then(async ({ getMessaging, deleteToken, isSupported }) => { if (await isSupported()) await deleteToken(getMessaging()); }),
  ]);
  await Promise.race([work, new Promise(r => setTimeout(r, 3000))]);
};

/** Registers this device's FCM token (only when the VAPID key is configured). */
export const registerToken = async () => {
  const user = auth.currentUser;
  if (!VAPID_KEY || !user || user.isAnonymous || !pushEnabled()) return;
  const { getMessaging, getToken, isSupported } = await import('firebase/messaging');
  if (!(await isSupported())) return;
  const registration = await navigator.serviceWorker.ready;
  const token = await getToken(getMessaging(), { vapidKey: VAPID_KEY, serviceWorkerRegistration: registration });
  if (token) {
    try { localStorage.setItem(TOKEN_KEY, token); localStorage.setItem(PREF_KEY, user.uid); } catch { /* ignore */ }
    await setDoc(doc(db, 'users', user.uid, 'private', 'push'), { tokens: arrayUnion(token), updatedAt: serverTimestamp() }, { merge: true });
  }
};

/** Show a system notification while the tab is hidden (works without FCM). */
export const showLocalNotification = async (title: string, body: string, url = '/feed') => {
  // A registered device gets the real push; a second one from the open tab would only repeat it
  if (!pushEnabled() || readToken() || document.visibilityState === 'visible') return;
  try {
    const reg = await navigator.serviceWorker.getRegistration();
    if (reg) await reg.showNotification(title, { body, icon: '/icon-192.png', badge: '/icon-192.png', data: { url }, tag: 'naturegram-activity' } as NotificationOptions);
    else new Notification(title, { body, icon: '/icon-192.png' });
  } catch { /* ignore */ }
};
