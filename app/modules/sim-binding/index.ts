// FILE PURPOSE: The JS entry point for the local "sim-binding" Expo native
// module (Kotlin in modules/sim-binding/android). Not imported directly by
// app code: src/lib/simBinding.ts looks the module up by its registered
// name ("SimBinding") with requireOptionalNativeModule, the same pattern as
// modules/pip-controller. This file only gives the module a conventional
// entry point in case build tooling expects one.
import { requireOptionalNativeModule } from 'expo';

export default requireOptionalNativeModule('SimBinding');
