/**
 * Server policy decisions behind one Authorizer seam (ADR-024, TD-BROWSER-15).
 */

export * from './authorizer.js';
export * from './cedar-authorizer.js';
export * from './cedar-generator.js';
export * from './check.js';
export * from './legacy-authorizer.js';
export * from './memoized-authorizer.js';
export { asksOnRisk, type OperatorAnswers, operatorCheck } from './operator-check.js';
export * from './policy-file.js';
export { firstDifference, migratePolicyDocument } from './policy-migrate.js';
export { combineControls } from './ruled-controls.js';
export * from './shadow-authorizer.js';
export * from './tenant-binding.js';
export { HOSTED_RULE, UnruledRefusedAuthorizer } from './unruled-refused.js';
