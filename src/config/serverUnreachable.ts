/**
 * What a user sees while the app cannot load (AC-975): from the Service Worker
 * if the app's page does not arrive, from the app if the session check gets no
 * answer. Not in `strings.ts`, or the worker would carry every string of the app.
 */
export const SERVER_UNREACHABLE = {
  message: 'Der Server ist gerade nicht erreichbar.',
  askForVpn: 'Ist das VPN eingeschaltet?',
  noInternet: 'Dieses Gerät hat keine Internetverbindung.',
  opensByItself: 'Die App öffnet sich von selbst, sobald die Verbindung steht.',
  nextTryAfterSeconds: 5,
} as const;
