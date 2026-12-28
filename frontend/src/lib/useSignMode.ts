import { useEffect, useState } from 'react';

export type SignMode = 'in_person' | 'email';

/**
 * Which way the holder signs. Defaults to EMAIL whenever there is an address
 * to send to, because an in-person default silently sends nothing: an IC who
 * is not at the counter never hears about the record, and it sits "Awaiting
 * signature" until it expires. With no address, signing here is the only way.
 *
 * Follows the address until the user picks a mode themselves; after that their
 * choice stands (except that email is impossible with no address).
 */
export function useSignMode(hasEmail: boolean): [SignMode, (m: SignMode) => void] {
  const [mode, setMode] = useState<SignMode>(hasEmail ? 'email' : 'in_person');
  const [chosen, setChosen] = useState(false);
  useEffect(() => {
    if (!hasEmail) setMode('in_person');
    else if (!chosen) setMode('email');
  }, [hasEmail, chosen]);
  return [mode, (m: SignMode) => { setChosen(true); setMode(m); }];
}

/** The plain warning shown whenever in-person signing is selected. */
export const IN_PERSON_WARNING = 'No email will be sent — the holder must sign on this device.';
