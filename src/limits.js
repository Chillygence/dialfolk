// For incoming calls. Change them here and run the setup again.
export const LIMITS = { callsPerHourPerNumber: 5, callsPerDay: 20, minutesPerDay: 30, secondsPerCall: 300 };
export const RECORDING_DAYS = 30;

// If a call reaches nobody, the assistant tries again. Hours are in the owner's time zone.
export const RETRY = { times: 1, afterMinutes: 60, fromHour: 8, untilHour: 21 };
// How long the assistant remembers what a missed call was about, in case the person calls back.
export const CALLBACK_DAYS = 7;
