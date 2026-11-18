/**
 * Calling through the built-in voice server (`backend/voice`) is on only where the
 * self-hosted Rust backend runs it. Hosted builds leave the flag unset, so no Calling
 * page, live board or desk appears there and nothing calls the `voice` function.
 */
export const voiceCallingEnabled = process.env.NEXT_PUBLIC_VOICE_CALLING === 'on';
