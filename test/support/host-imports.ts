/** Live-host type boundary. Standalone builds use the isolated #imports shim. */
import type { H3Event } from 'h3';
import type { SharedRuntimeConfig, SharedPublicRuntimeConfig } from '../../../or3-chat/.nuxt/types/runtime-config';

export declare function useRuntimeConfig(event?: H3Event): SharedRuntimeConfig & {
    // The optional hosted-billing module augments public config only when loaded.
    public: SharedPublicRuntimeConfig & { cloudAccessPolicyEnabled?: boolean };
};
