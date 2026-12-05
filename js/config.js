
export const USE_FIREBASE = true; 

/* Where device readings come from.
   "supabase" — the collar's readings (supabase/schema.sql), read through
                /api/readings with the signed-in account's token.
   "firebase" — the old Firestore `readings` collection, kept as a rollback.
   Pets, reports and accounts stay in Firebase either way. */
export const READINGS_SOURCE = "supabase";

/* Where pets, reports and vet registrations go.
   "supabase" — Supabase is the primary store (through /api/data) and Firestore
                is written alongside as the backup. If Supabase is unreachable
                the change goes to Firestore and is replayed later, so both
                databases end up holding every record.
   "firebase" — the old Firestore-only behaviour, kept as a switch-back. */
export const DATA_SOURCE = "supabase";

export const firebaseConfig = {
  apiKey: "AIzaSyBSWOuJi7vZ71qfZfUlpn4cAU-m5UdsscA",
  authDomain: "vetscan360.firebaseapp.com",
  projectId: "vetscan360",
  storageBucket: "vetscan360.firebasestorage.app",
  messagingSenderId: "952110644741",
  appId: "1:952110644741:web:b4788bc464993b9a7ee66c",
};


export const DEMO = {
  
  offlineMode: false,

  vetPasscode: "vet360",
};

export const ADMIN_EMAIL = "admin.vetscan360@gmail.com";
