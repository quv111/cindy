import { useEffect, useState, useSyncExternalStore } from 'react';
import { AppState } from 'react-native';
import * as SecureStore from 'expo-secure-store';
import { getMobileAuthOwner, isMobileAuthOwnerCurrent, subscribeMobileAuthOwner, type MobileAuthOwnerGeneration } from '../auth/authOwnerGeneration';
import { mobileAgentApiKeyName } from './expoServices';

/** Check only this owner's Agent SecureStore item before channel or local file reads. */
export function useAgentCredentialGate(owner: MobileAuthOwnerGeneration): boolean {
  const current = useSyncExternalStore(subscribeMobileAuthOwner, getMobileAuthOwner);
  const [readableOwner, setReadableOwner] = useState<MobileAuthOwnerGeneration | null>(null);
  const [foreground, setForeground] = useState(AppState.currentState === 'active');
  useEffect(() => {
    let mounted = true;
    let checking = false;
    const check = async () => {
      if (checking || AppState.currentState !== 'active') return;
      checking = true;
      try {
        const keyName = mobileAgentApiKeyName(owner);
        await SecureStore.getItemAsync(keyName);
        if (mounted && AppState.currentState === 'active' && isMobileAuthOwnerCurrent(owner)) setReadableOwner(owner);
      } catch {
        if (mounted) setReadableOwner(null);
      } finally { checking = false; }
    };
    void check();
    const subscription = AppState.addEventListener('change', next => {
      setForeground(next === 'active');
      if (next === 'active') void check();
      else if (mounted) setReadableOwner(null);
    });
    return () => { mounted = false; subscription.remove(); };
  }, [owner.accountId, owner.accountKey, owner.generation, owner.switching, current]);
  return foreground && !owner.switching && Boolean(owner.accountKey && owner.accountId)
    && isMobileAuthOwnerCurrent(owner)
    && readableOwner?.accountKey === owner.accountKey && readableOwner?.generation === owner.generation;
}
