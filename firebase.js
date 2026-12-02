// firebaseConfig.js
// The ONLY file you edit to connect the game to your Firebase project.
//
// HOW TO FILL IT IN
//  1. Firebase console -> your NEW project (the one for this game, not the
//     one your other game uses).
//  2. Project settings (the gear) -> "Your apps" -> add a Web app (the </>
//     icon) if there is none. Give it any name. You do NOT need Firebase
//     Hosting: the game is hosted on GitHub Pages.
//  3. The console shows a "firebaseConfig" object. Copy its values below.
//
// IS THIS SECRET? No. These values only say WHICH project to talk to, and
// every web app has to ship them. What protects your data is the security
// rules (see FIRESTORE_RULES in firebase.js) and the list of authorized
// domains, not hiding this file.
//
// While the values below are still the "YOUR_..." placeholders, the game
// simply runs without cloud features (offline mode): nothing breaks.

export const firebaseConfig = {
  apiKey: "YOUR_API_KEY",
  authDomain: "YOUR_PROJECT_ID.firebaseapp.com",
  projectId: "YOUR_PROJECT_ID",
  storageBucket: "YOUR_PROJECT_ID.firebasestorage.app",
  messagingSenderId: "YOUR_SENDER_ID",
  appId: "YOUR_APP_ID",
};

export default firebaseConfig;
