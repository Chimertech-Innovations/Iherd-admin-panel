import { initializeApp, getApps, getApp } from "firebase/app";
import { getAuth } from "firebase/auth";
import {
  initializeFirestore,
  getFirestore,
  persistentLocalCache,
  persistentMultipleTabManager,
} from "firebase/firestore";
import { getStorage } from "firebase/storage";

const projectId = import.meta.env.VITE_FIREBASE_PROJECT_ID || "mock-project-id";
const protectedProject = ["auth-b404a", "iherd"].includes(projectId.trim().toLowerCase());
const environmentLabel = protectedProject
  ? "PROD"
  : import.meta.env.VITE_FIREBASE_ENV_LABEL?.trim() || "DEV";
const isProductionProject = environmentLabel.toUpperCase() === "PROD";

const firebaseConfig = {
  apiKey: import.meta.env.VITE_FIREBASE_API_KEY || "mock-api-key",
  authDomain: import.meta.env.VITE_FIREBASE_AUTH_DOMAIN || "mock-auth-domain.firebaseapp.com",
  projectId,
  storageBucket: import.meta.env.VITE_FIREBASE_STORAGE_BUCKET || "mock-project-id.appspot.com",
  messagingSenderId: import.meta.env.VITE_FIREBASE_MESSAGING_SENDER_ID || "000000000000",
  appId: import.meta.env.VITE_FIREBASE_APP_ID || "1:000000000000:web:mockappid",
};

// Initialize Firebase
const app = getApps().length === 0 ? initializeApp(firebaseConfig) : getApp();
const auth = getAuth(app);

// Initialize Firestore with Persistent IndexedDB Cache and auto-detecting long polling in the browser
let db: ReturnType<typeof getFirestore>;
try {
  if (typeof window !== "undefined") {
    db = initializeFirestore(app, {
      experimentalAutoDetectLongPolling: true,
      localCache: persistentLocalCache({
        tabManager: persistentMultipleTabManager(),
      }),
    });
  } else {
    db = getFirestore(app);
  }
} catch {
  db = getFirestore(app);
}

const storage = getStorage(app);

export { app, auth, db, storage, projectId, environmentLabel, isProductionProject };
