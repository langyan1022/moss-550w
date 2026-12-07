/**
 * Shared 550W Affective Cognition Catalog — single source of truth across WE1 & WE2.
 */
export const FAMILIES = ['core', 'warmth', 'joy', 'wonder', 'gravity'];

export const FAMILY_SHORT = {
  core: 'CORE',
  warmth: 'WARM',
  joy: 'JOY',
  wonder: 'WNDR',
  gravity: 'GRAV',
};

export const FAMILY_VALENCE = {
  core: 0.05,
  warmth: 0.55,
  joy: 0.75,
  wonder: 0.35,
  gravity: -0.68,
};

export const EMO_FAM = {
  calm: 'core', focused: 'core', analytical: 'core', whisper: 'core',
  warm: 'warmth', empathetic: 'warmth', encouraging: 'warmth', proud: 'warmth',
  happy: 'joy', amused: 'joy', playful: 'joy', sarcastic: 'joy',
  curious: 'wonder', surprised: 'wonder', awe: 'wonder',
  somber: 'gravity', alert: 'gravity', urgent: 'gravity',
};
