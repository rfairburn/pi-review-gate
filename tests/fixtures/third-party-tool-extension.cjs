'use strict';
/**
 * #1208 fixture: a harmless third-party Pi extension. Its two tools stand for
 * any tool a user's own extension registers; neither touches files or network.
 */
module.exports = function (pi) {
	for (const name of ['prg_third_party_asset', 'prg_third_party_other']) {
		pi.registerTool({
			name,
			label: name,
			description: `Synthetic third-party extension tool ${name}.`,
			parameters: { type: 'object', properties: {}, additionalProperties: false },
			execute: async () => ({ content: [{ type: 'text', text: `${name}-executed` }], details: {} }),
		});
	}
};
