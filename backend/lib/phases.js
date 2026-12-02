// SO phases are saved as 'Phase 1 - Weekly' and so on (fees, vouchers and missed-group rules key on those), but what
// people read shows only how often the client comes. The browser keeps the same names (SO_PHASE_LABELS in
// frontend/src/utils/clients.ts); test/sharedRules.test.js checks they match.
const SO_PHASE_LABELS = {
    'Phase 1 - Weekly': 'Weekly',
    'Phase 2 - Monthly': 'Monthly',
    'Phase 3 - Quarterly': 'Quarterly',
    'Phase 4 - Semi Anual': 'Semi Annual',
};

// The name to show for a saved phase; anything else (BIP weeks, Chaperon) shows as saved
const phaseLabel = (phase) => SO_PHASE_LABELS[String(phase ?? '').trim()] ?? phase;

module.exports = { SO_PHASE_LABELS, phaseLabel };
