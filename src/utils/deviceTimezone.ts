import * as Localization from 'expo-localization';

/**
 * Fuso orario IANA del dispositivo (es. "Europe/Rome"), o null se non si riesce a leggerlo.
 *
 * expo-localization lo prende dal sistema; Intl resta come riserva, perché con JSC su
 * Android spesso manca. Nessun "UTC" di ripiego: il server userebbe quel fuso per
 * giorni e orari delle ricorrenze e delle notifiche.
 */
export function getDeviceTimezone(): string | null {
  try {
    const fromSystem = Localization.getCalendars()[0]?.timeZone;
    if (fromSystem) {
      return fromSystem;
    }
  } catch {
    // modulo nativo non disponibile
  }
  try {
    const fromIntl = Intl.DateTimeFormat().resolvedOptions().timeZone;
    if (fromIntl) {
      return fromIntl;
    }
  } catch {
    // Intl assente
  }
  return null;
}
