/**
 * Bundled default pricing table.
 *
 * Shipped with the package so `mr price` works out of the box with zero
 * setup. Users can override it by placing their own table at
 * `.modelreceipt/providers.json` (the CLI prefers the override when
 * present). Prices are USD per million tokens, transcribed from provider
 * published pricing pages; cache multipliers follow the convention that
 * cache-read is a fraction of input price and cache-write a multiple.
 *
 * This module is pure data + a typed constant: no fs, no paths.
 */

import type { PricingTable } from "./pricing.js";

export const DEFAULT_PRICING_TABLE: PricingTable = {
  version: "2026.12.01",
  updated_at: "2026-12-01",
  providers: {
    anthropic: {
      display_name: "Anthropic",
      models: {
        "claude-opus-4-1": {
          input_per_mtok: 15,
          output_per_mtok: 75,
          cache_read_multiplier: 0.1,
          cache_write_multiplier: 1.25,
          reasoning_per_mtok: null,
          effective_from: "2025-08-05",
          effective_until: null,
          notes: "Published pricing, opus-4-1 tier.",
        },
        "claude-sonnet-4-5": {
          input_per_mtok: 3,
          output_per_mtok: 15,
          cache_read_multiplier: 0.1,
          cache_write_multiplier: 1.25,
          reasoning_per_mtok: null,
          effective_from: "2025-09-29",
          effective_until: null,
          notes: "Published pricing, sonnet-4-5 tier.",
        },
        "claude-3-5-haiku": {
          input_per_mtok: 0.8,
          output_per_mtok: 4,
          cache_read_multiplier: 0.1,
          cache_write_multiplier: 1.25,
          reasoning_per_mtok: null,
          effective_from: "2024-10-01",
          effective_until: null,
          notes: "Published pricing, haiku tier.",
        },
      },
    },
    openai: {
      display_name: "OpenAI",
      models: {
        "gpt-5": {
          input_per_mtok: 1.25,
          output_per_mtok: 10,
          cache_read_multiplier: 0.1,
          cache_write_multiplier: 1,
          reasoning_per_mtok: null,
          effective_from: "2025-08-07",
          effective_until: null,
          notes: "Published pricing; reasoning tokens billed at output rate.",
        },
        "gpt-5-mini": {
          input_per_mtok: 0.25,
          output_per_mtok: 2,
          cache_read_multiplier: 0.1,
          cache_write_multiplier: 1,
          reasoning_per_mtok: null,
          effective_from: "2025-08-07",
          effective_until: null,
          notes: "Published pricing; reasoning tokens billed at output rate.",
        },
        "gpt-4.1": {
          input_per_mtok: 2,
          output_per_mtok: 8,
          cache_read_multiplier: 0.25,
          cache_write_multiplier: 1,
          reasoning_per_mtok: null,
          effective_from: "2025-04-14",
          effective_until: null,
          notes: "Published pricing; cached input at 25%.",
        },
        o3: {
          input_per_mtok: 2,
          output_per_mtok: 8,
          cache_read_multiplier: 0.25,
          cache_write_multiplier: 1,
          reasoning_per_mtok: null,
          effective_from: "2025-04-16",
          effective_until: null,
          notes: "Published pricing; reasoning tokens billed at output rate.",
        },
      },
    },
  },
};