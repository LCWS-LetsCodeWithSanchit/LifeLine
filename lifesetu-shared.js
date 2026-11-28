import { initializeApp } from "https://www.gstatic.com/firebasejs/13.4.0/firebase-app.js";
import {
  initializeAuth,
  indexedDBLocalPersistence,
  createUserWithEmailAndPassword,
  signInWithEmailAndPassword,
  updateProfile,
  signOut,
  onAuthStateChanged
} from "https://www.gstatic.com/firebasejs/13.4.0/firebase-auth.js";
import {
  initializeFirestore,
  doc,
  setDoc,
  getDoc,
  onSnapshot,
  serverTimestamp
} from "https://www.gstatic.com/firebasejs/13.4.0/firebase-firestore.js";

const firebaseConfig = {
  apiKey: "AIzaSyArtZMLDZb8GJMJn3jCzvTi2789VMFtnAs",
  authDomain: "lifesetu-767e6.firebaseapp.com",
  projectId: "lifesetu-767e6",
  storageBucket: "lifesetu-767e6.firebasestorage.app",
  messagingSenderId: "832748029543",
  appId: "1:832748029543:web:15607896cfaa291e64b6c2"
};

const SHARED_GRID_KEY = "lifesetu_shared_grid_v4";
const NEIGHBOR_RANGE = 2; // e.g., Flat 453 alerts 452 and 451 in same tower

function nowTime() {
  return new Date().toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" });
}

function parseFlatNumber(flatStr) {
  if (!flatStr) return null;
  const match = String(flatStr).match(/(\d+)/);
  return match ? parseInt(match[1], 10) : null;
}

function normalizeTower(towerStr) {
  return String(towerStr || "").trim().toLowerCase();
}

const defaultProfile = {
  tower: "",
  flat: "",
  primaryContact: "",
  backupContact: "",
  bloodGroup: "B+",
  allergies: "None reported",
  conditions: "None reported",
  consentEnabled: true
};

let sharedAudioCtx = null;

function isAudioReady() {
  return Boolean(sharedAudioCtx && sharedAudioCtx.state === "running");
}

async function unlockAudio() {
  try {
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    if (!AudioCtx) return false;
    if (!sharedAudioCtx) sharedAudioCtx = new AudioCtx();
    if (sharedAudioCtx.state === "suspended") {
      await sharedAudioCtx.resume();
    }
    return sharedAudioCtx.state === "running";
  } catch (_) {
    return false;
  }
}

function playSosSound(mode = "sos") {
  try {
    if (!sharedAudioCtx) {
      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      if (AudioCtx) sharedAudioCtx = new AudioCtx();
    }
    if (!sharedAudioCtx) return;
    if (sharedAudioCtx.state === "suspended") {
      sharedAudioCtx.resume().catch(() => {});
    }
    const now = sharedAudioCtx.currentTime;
    const pulses = mode === "neighbor" ? [0, 0.25] : [0, 0.28, 0.56];
    pulses.forEach((offset, idx) => {
      const osc = sharedAudioCtx.createOscillator();
      const gain = sharedAudioCtx.createGain();
      osc.type = mode === "neighbor" ? "sine" : "triangle";
      const baseFreq = mode === "neighbor" ? 740 : 880;
      const altFreq = mode === "neighbor" ? 932.33 : 1046.5;
      osc.frequency.setValueAtTime(idx % 2 === 0 ? baseFreq : altFreq, now + offset);
      gain.gain.setValueAtTime(0.001, now + offset);
      gain.gain.exponentialRampToValueAtTime(mode === "neighbor" ? 0.24 : 0.32, now + offset + 0.03);
      gain.gain.exponentialRampToValueAtTime(0.001, now + offset + 0.21);
      osc.connect(gain);
      gain.connect(sharedAudioCtx.destination);
      osc.start(now + offset);
      osc.stop(now + offset + 0.22);
    });
  } catch (_) {}
}

function requestDesktopNotifPermission() {
  try {
    if ("Notification" in window && Notification.permission === "default") {
      Notification.requestPermission().catch(() => {});
    }
  } catch (_) {}
}

function fireDesktopNotification(title, body, tag) {
  try {
    if ("Notification" in window && Notification.permission === "granted") {
      new Notification(title, {
        body,
        tag,
        requireInteraction: true
      });
    }
  } catch (_) {}
}

export function createGridClient(roleKey) {
  const roleApp = initializeApp(firebaseConfig, `lifesetu_${roleKey}`);
  const auth = initializeAuth(roleApp, {
    persistence: indexedDBLocalPersistence
  });
  const db = initializeFirestore(roleApp, {
    experimentalForceLongPolling: true
  });

  const ROLE_PROFILE_KEY = `lifesetu_role_profile_${roleKey}`;

  let state = loadState();
  let currentUser = null;
  let listeners = [];
  let unsubGrid = null;
  let subscribedSlug = null;
  let lastAlertedIncidentId = null;
  let sirenInterval = null;
  let sirenIncidentId = null;

  function isNeighborFlatAlert(inc) {
    if (roleKey !== "resident" || !inc) return false;
    const myTower = normalizeTower(state.profile.tower);
    const incTower = normalizeTower(inc.tower);
    if (!myTower || !incTower || myTower !== incTower) return false;

    const myFlatNum = parseFlatNumber(state.profile.flat);
    const incFlatNum = parseFlatNumber(inc.flat);
    if (myFlatNum === null || incFlatNum === null) return false;
    if (myFlatNum === incFlatNum) return false;

    const diff = incFlatNum - myFlatNum;
    return diff > 0 && diff <= NEIGHBOR_RANGE;
  }

  function stopSirenLoop() {
    if (sirenInterval) {
      clearInterval(sirenInterval);
      sirenInterval = null;
    }
    sirenIncidentId = null;
  }

  function startSirenLoop(incidentId, soundMode = "sos") {
    if (sirenInterval && sirenIncidentId === incidentId) return;
    stopSirenLoop();
    sirenIncidentId = incidentId;
    playSosSound(soundMode);
    sirenInterval = setInterval(() => {
      const inc = state.activeIncident;
      if (!inc || inc.id !== incidentId || inc.medicalAccepted) {
        stopSirenLoop();
        return;
      }
      if (roleKey === "resident" && !isNeighborFlatAlert(inc)) {
        stopSirenLoop();
        return;
      }
      playSosSound(soundMode);
    }, 3500);
  }

  window.addEventListener(
    "pointerdown",
    async () => {
      await unlockAudio();
      requestDesktopNotifPermission();
      const inc = state.activeIncident;
      if (inc && !inc.medicalAccepted) {
        if (roleKey === "medical" || roleKey === "guard") {
          startSirenLoop(inc.id, "sos");
        } else if (isNeighborFlatAlert(inc)) {
          startSirenLoop(inc.id, "neighbor");
        }
      }
      listeners.forEach((fn) => fn(state));
    },
    { once: true }
  );

  function loadSharedGrid() {
    try {
      const raw = localStorage.getItem(SHARED_GRID_KEY);
      if (raw) return JSON.parse(raw);
    } catch (_) {}
    return {
      society: "Greenwood Heights • Greater Noida",
      activeIncident: null,
      auditLogs: [
        { id: "init", time: nowTime(), actor: "GRID", message: "LifeSetu multi-page response grid ready.", type: "info" }
      ]
    };
  }

  function loadRoleProfile() {
    try {
      const raw = localStorage.getItem(ROLE_PROFILE_KEY);
      if (raw) return JSON.parse(raw);
    } catch (_) {}
    return {
      registrationCompleted: false,
      profile: { ...defaultProfile }
    };
  }

  function loadState() {
    const grid = loadSharedGrid();
    const roleData = loadRoleProfile();
    return {
      society: grid.society || "Greenwood Heights • Greater Noida",
      registrationCompleted: Boolean(roleData.registrationCompleted),
      profile: { ...defaultProfile, ...(roleData.profile || {}) },
      activeIncident: grid.activeIncident || null,
      auditLogs: Array.isArray(grid.auditLogs) ? grid.auditLogs : []
    };
  }

  function saveState() {
    try {
      localStorage.setItem(
        SHARED_GRID_KEY,
        JSON.stringify({
          society: state.society,
          activeIncident: state.activeIncident,
          auditLogs: state.auditLogs
        })
      );
      localStorage.setItem(
        ROLE_PROFILE_KEY,
        JSON.stringify({
          registrationCompleted: state.registrationCompleted,
          profile: state.profile
        })
      );
    } catch (_) {}
  }

  function syncAlertState() {
    const inc = state.activeIncident;
    if (!inc) {
      lastAlertedIncidentId = null;
      stopSirenLoop();
      return;
    }

    const neighborAlert = isNeighborFlatAlert(inc);
    const shouldSound = roleKey === "medical" || roleKey === "guard" || neighborAlert;

    if (shouldSound) {
      if (inc.medicalAccepted) {
        stopSirenLoop();
      } else {
        startSirenLoop(inc.id, neighborAlert ? "neighbor" : "sos");
      }

      if (inc.id !== lastAlertedIncidentId) {
        lastAlertedIncidentId = inc.id;
        if (neighborAlert) {
          const title = `Neighbor SOS — Flat ${inc.flat} (${inc.tower})`;
          const body = `SOS #${inc.id} active near Flat ${state.profile.flat}.`;
          toast(title, body, "warning");
          fireDesktopNotification(title, body, `lifesetu-neighbor-${inc.id}`);
        } else if (roleKey === "medical" || roleKey === "guard") {
          const title = `SOS #${inc.id} — ${inc.tower}, Flat ${inc.flat}`;
          const body =
            roleKey === "medical"
              ? `Medical response required (${inc.source}).`
              : `Clear gate, hold lift & dispatch kit (${inc.source}).`;
          toast(title, body, "danger");
          fireDesktopNotification(title, body, `lifesetu-sos-${inc.id}`);
        }
      }
    } else {
      stopSirenLoop();
    }
  }

  function notify() {
    syncAlertState();
    listeners.forEach((fn) => fn(state));
  }

  window.addEventListener("storage", (e) => {
    if (e.key === SHARED_GRID_KEY && e.newValue) {
      const grid = loadSharedGrid();
      state.society = grid.society || state.society;
      state.activeIncident = grid.activeIncident || null;
      state.auditLogs = Array.isArray(grid.auditLogs) ? grid.auditLogs : state.auditLogs;
      notify();
    }
  });

  function getSocietySlug() {
    return state.society.toLowerCase().replace(/[^a-z0-9]+/g, "-");
  }

  function getSocietyRef() {
    return doc(db, "lifesetu_societies", getSocietySlug());
  }

  async function pushGridDoc() {
    saveState();
    notify();
    if (!auth.currentUser) return;
    try {
      await setDoc(
        getSocietyRef(),
        {
          society: state.society,
          activeIncident: state.activeIncident,
          auditLogs: state.auditLogs.slice(0, 25),
          updatedAt: serverTimestamp()
        },
        { merge: true }
      );
    } catch (err) {
      if (err?.name !== "AbortError") {
        console.warn("Firestore grid sync skipped:", err?.code || err?.message || err);
      }
    }
  }

  function subscribeGrid() {
    if (!auth.currentUser) return;
    const slug = getSocietySlug();
    if (unsubGrid && subscribedSlug === slug) return;
    if (unsubGrid) {
      try { unsubGrid(); } catch (_) {}
      unsubGrid = null;
    }
    subscribedSlug = slug;

    try {
      unsubGrid = onSnapshot(
        getSocietyRef(),
        (snap) => {
          if (snap.exists()) {
            const d = snap.data();
            if (d.activeIncident !== undefined) state.activeIncident = d.activeIncident;
            if (Array.isArray(d.auditLogs) && d.auditLogs.length) state.auditLogs = d.auditLogs;
            saveState();
            notify();
          }
        },
        (err) => {
          if (err?.name !== "AbortError") {
            console.warn("Firestore listener fallback:", err?.code || err?.message || err);
          }
        }
      );
    } catch (err) {
      if (err?.name !== "AbortError") {
        console.warn("Firestore subscribe error:", err?.code || err?.message || err);
      }
    }
  }

  function toast(title, sub = "", tone = "info") {
    const box = document.getElementById("toastContainer");
    if (!box) return;
    const toneMap = {
      danger: "border-rose-500/70 bg-rose-950/95 text-rose-100",
      success: "border-emerald-500/50 bg-emerald-950/95 text-emerald-100",
      warning: "border-amber-500/60 bg-amber-950/95 text-amber-100",
      info: "border-sky-500/50 bg-gray-900/95 text-gray-100"
    };
    const el = document.createElement("div");
    el.className = `pointer-events-auto border p-3 shadow-xl ${toneMap[tone] || toneMap.info}`;
    el.innerHTML = `<div class="text-xs font-bold">${title}</div>${sub ? `<div class="text-[11px] opacity-85 mt-0.5">${sub}</div>` : ""}`;
    box.appendChild(el);
    setTimeout(() => el.remove(), tone === "danger" || tone === "warning" ? 7000 : 3800);
  }

  async function logEvent(actor, message, type = "info") {
    state.auditLogs.unshift({
      id: Date.now() + "-" + Math.random().toString(36).slice(2, 6),
      time: nowTime(),
      actor,
      message,
      type
    });
    state.auditLogs = state.auditLogs.slice(0, 40);
    await pushGridDoc();
  }

  return {
    getState: () => state,
    onStateChange: (fn) => listeners.push(fn),
    toast,
    logEvent,
    playSosSound,
    isAudioReady,
    isNeighborAlertActive: () => isNeighborFlatAlert(state.activeIncident),
    async enableAlertSound() {
      const unlocked = await unlockAudio();
      requestDesktopNotifPermission();
      const inc = state.activeIncident;
      if (inc && !inc.medicalAccepted) {
        if (roleKey === "medical" || roleKey === "guard") {
          startSirenLoop(inc.id, "sos");
        } else if (isNeighborFlatAlert(inc)) {
          startSirenLoop(inc.id, "neighbor");
        } else {
          playSosSound("neighbor");
        }
      } else {
        playSosSound("neighbor");
      }
      listeners.forEach((fn) => fn(state));
      return unlocked;
    },
    getUserLabel: () => (currentUser && (currentUser.displayName || currentUser.email)) || roleKey.toUpperCase(),
    isRegistrationComplete: () => {
      const p = state.profile || {};
      return Boolean(state.registrationCompleted && p.tower && p.flat && p.primaryContact && p.backupContact);
    },
    async signUp(name, email, password) {
      await unlockAudio();
      requestDesktopNotifPermission();
      state.registrationCompleted = false;
      state.profile = { ...defaultProfile };
      saveState();
      const cred = await createUserWithEmailAndPassword(auth, email, password);
      await updateProfile(cred.user, { displayName: name });
      currentUser = cred.user;
    },
    async signIn(email, password) {
      await unlockAudio();
      requestDesktopNotifPermission();
      const cred = await signInWithEmailAndPassword(auth, email, password);
      currentUser = cred.user;
      try {
        const snap = await getDoc(doc(db, "lifesetu_users", currentUser.uid));
        if (snap.exists()) {
          const d = snap.data();
          if (d.society) state.society = d.society;
          if (typeof d.registrationCompleted === "boolean") state.registrationCompleted = d.registrationCompleted;
          if (d.profile) state.profile = { ...state.profile, ...d.profile };
          saveState();
        }
      } catch (err) {
        if (err?.name !== "AbortError") {
          console.warn("Profile read fallback:", err?.code || err?.message || err);
        }
      }
    },
    async logout() {
      stopSirenLoop();
      if (unsubGrid) {
        try { unsubGrid(); } catch (_) {}
        unsubGrid = null;
        subscribedSlug = null;
      }
      currentUser = null;
      state.registrationCompleted = false;
      state.profile = { ...defaultProfile };
      localStorage.removeItem(ROLE_PROFILE_KEY);
      try { await signOut(auth); } catch (_) {}
    },
    async saveRegistration(payload) {
      await unlockAudio();
      requestDesktopNotifPermission();
      state.society = payload.society;
      state.registrationCompleted = true;
      state.profile = { ...state.profile, ...payload };
      saveState();
      subscribeGrid();

      const activeUser = auth.currentUser || currentUser;
      if (activeUser) {
        try {
          await activeUser.getIdToken(false);
          await setDoc(
            doc(db, "lifesetu_users", activeUser.uid),
            {
              role: roleKey,
              name: activeUser.displayName || activeUser.email || "",
              email: activeUser.email || "",
              society: state.society,
              registrationCompleted: true,
              profile: state.profile,
              updatedAt: serverTimestamp()
            },
            { merge: true }
          );
        } catch (err) {
          if (err?.name !== "AbortError") {
            console.warn("Firestore profile write fallback:", err?.code || err?.message || err);
            toast("Saved Locally", "Cloud write restricted; active in local grid.", "warning");
          }
        }
      }

      await logEvent(
        "REGISTRATION",
        `${roleKey.toUpperCase()} completed registration (${state.profile.tower} • ${state.profile.flat}).`,
        "success"
      );
    },
    async triggerSos(source) {
      if (state.activeIncident) {
        toast("SOS Already Active", `Incident #${state.activeIncident.id} is live.`, "warning");
        return;
      }
      await unlockAudio();
      playSosSound("sos");
      const id = "LS-" + Math.floor(1000 + Math.random() * 9000);
      state.activeIncident = {
        id,
        source,
        tower: state.profile.tower || "Tower B",
        flat: state.profile.flat || "453",
        triggeredAt: nowTime(),
        secondsRemaining: 45,
        escalated: false,
        medicalAccepted: false,
        medicalStaffName: null,
        gateCleared: false,
        gateClearedAt: null,
        liftHeld: false,
        liftHeldAt: null,
        kitDispatched: false,
        kitDispatchedAt: null
      };
      await logEvent("SOS", `[${id}] SOS triggered via ${source} at ${state.activeIncident.tower}, Flat ${state.activeIncident.flat}.`, "danger");
      toast(`SOS #${id} Dispatched`, "Alert sent to Medical, Guard & nearby flats.", "danger");
    },
    async tickTimer(nextSec) {
      if (!state.activeIncident || state.activeIncident.medicalAccepted) return;
      state.activeIncident.secondsRemaining = nextSec;
      saveState();
      notify();
    },
    async escalateIncident() {
      if (!state.activeIncident || state.activeIncident.escalated) return;
      state.activeIncident.secondsRemaining = 0;
      state.activeIncident.escalated = true;
      await logEvent("ESCALATION", `Timer expired! Escalated to backup contact: ${state.profile.backupContact}.`, "warning");
      toast("Escalated to Backup", state.profile.backupContact, "warning");
    },
    async acceptMedical(staffName) {
      if (!state.activeIncident) return;
      stopSirenLoop();
      state.activeIncident.medicalAccepted = true;
      state.activeIncident.medicalStaffName = staffName;
      await logEvent("MEDICAL", `Medical responder (${staffName}) accepted incident #${state.activeIncident.id}.`, "success");
      toast("Dispatch Accepted", `Responding to ${state.activeIncident.tower} • ${state.activeIncident.flat}`, "success");
    },
    async guardAction(kind) {
      if (!state.activeIncident) return;
      const t = nowTime();
      if (kind === "gate" && !state.activeIncident.gateCleared) {
        state.activeIncident.gateCleared = true;
        state.activeIncident.gateClearedAt = t;
        await logEvent("GUARD", `Main Gate cleared for EMS at ${t}.`, "success");
        toast("Main Gate Cleared", "EMS access open.", "success");
      }
      if (kind === "lift" && !state.activeIncident.liftHeld) {
        state.activeIncident.liftHeld = true;
        state.activeIncident.liftHeldAt = t;
        await logEvent("GUARD", `Service lift held at lobby at ${t}.`, "success");
        toast("Lift Dedicated", "Service lift held at lobby.", "success");
      }
      if (kind === "kit" && !state.activeIncident.kitDispatched) {
        state.activeIncident.kitDispatched = true;
        state.activeIncident.kitDispatchedAt = t;
        await logEvent("KEYHOLDER", `First-aid kit dispatched & keyholders notified at ${t}.`, "success");
        toast("Kit Dispatched", "Runner & keyholders alerted.", "success");
      }
    },
    async closeIncident(reason) {
      if (!state.activeIncident) return;
      stopSirenLoop();
      const id = state.activeIncident.id;
      state.activeIncident = null;
      await logEvent("CLOSED", `[${id}] ${reason}.`, "success");
      toast("Incident Closed", reason, "success");
    },
    initAuth(onReady) {
      onAuthStateChanged(auth, async (user) => {
        if (user) {
          currentUser = user;
          try {
            const snap = await getDoc(doc(db, "lifesetu_users", user.uid));
            if (snap.exists()) {
              const d = snap.data();
              if (d.society) state.society = d.society;
              if (typeof d.registrationCompleted === "boolean") state.registrationCompleted = d.registrationCompleted;
              if (d.profile) state.profile = { ...state.profile, ...d.profile };
              saveState();
            }
          } catch (err) {
            if (err?.name !== "AbortError") {
              console.warn("Auth state profile load skipped:", err?.code || err?.message || err);
            }
          }
          subscribeGrid();
          syncAlertState();
          onReady(user);
        } else {
          stopSirenLoop();
          onReady(null);
        }
      });
    }
  };
}
