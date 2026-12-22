import fs from 'fs';
import path from 'path';
import { load as loadYaml } from 'js-yaml';
import { logServerEvent } from '@/lib/server-logger';
import { EMBEDDED_STRATEGIES_CONFIG } from '@/lib/dispute-strategies-embedded';

// Check if running in serverless environment (no file system access)
const _isServerless = process.env.VERCEL || process.env.AWS_LAMBDA_FUNCTION_NAME || process.env.CLOUDFLARE_WORKER;

// Type definitions for dispute configuration
export interface LegalCitation {
  section: string;
  code: string;
  description: string;
}

export interface Metro2Field {
  field: string;
  codes?: string[];
  format?: string;
  description: string;
  requirement?: string;
}

export interface Methodology {
  name: string;
  description: string;
  round_range: number[];
  target_recipients: string[];
  best_for: string[];
  /** Absent for a non-adversarial methodology such as a goodwill request, which cites no statute. */
  legal_citations?: {
    primary: LegalCitation[];
    secondary?: LegalCitation[];
  };
  success_indicators?: string[];
  metro2_fields?: {
    base_segment: Metro2Field[];
    k_segment?: Metro2Field[];
  };
  required_documentation?: string[];
  approach?: string;
  key_elements?: string[];
}

export interface BureauConfig {
  name: string;
  address: string;
  phone: string;
  online_dispute: string;
  fax: string;
  specific_requirements: string[];
  response_timeframe_days: number;
  investigation_methods: string[];
  opt_out_letter?: boolean;
}

export interface ReasonCode {
  code: string;
  label: string;
  description: string;
  methodology_fit: string[];
  fcra_section?: string;
  dispute_strength: string;
  requires_documentation?: string[];
  metro2_field?: string;
}

export interface ReasonCodeCategory {
  [key: string]: ReasonCode[];
}

export interface DisputeOutcome {
  code: string;
  label: string;
  description: string;
  next_action: string | null;
  is_success: boolean | string;
  fcra_violation?: boolean;
}

export interface ItemTypeConfig {
  recommended_methodologies: string[];
  common_issues: string[];
  required_metro2_fields?: string[];
  reporting_limit_years?: number;
}

export interface DisputeStrategiesConfig {
  version: string;
  methodologies: Record<string, Methodology>;
  bureaus: Record<string, BureauConfig>;
  reason_codes: ReasonCodeCategory;
  outcomes: DisputeOutcome[];
  item_types: Record<string, ItemTypeConfig>;
}

// Cache for loaded configs
let strategiesConfig: DisputeStrategiesConfig | null = null;

const CONFIG_DIR = path.join(process.cwd(), 'config');

// The embedded fallback for serverless environments is generated from the YAML (npm run config:sync).


// Load main strategies config
export function loadStrategiesConfig(): DisputeStrategiesConfig {
  if (strategiesConfig) {
    return strategiesConfig;
  }

  // Try loading from file system first
  try {
    const configPath = path.join(CONFIG_DIR, 'dispute-strategies.yaml');
    const fileContents = fs.readFileSync(configPath, 'utf8');
    strategiesConfig = loadYaml(fileContents) as DisputeStrategiesConfig;
    return strategiesConfig;
  } catch {
    // Fall back to embedded config for serverless environments
    logServerEvent({ level: 'warn', event: 'server.lib.dispute.config.loader.warn' });
    strategiesConfig = EMBEDDED_STRATEGIES_CONFIG;
    return strategiesConfig;
  }
}

// Get methodology details
export function getMethodology(methodologyKey: string): Methodology | null {
  const config = loadStrategiesConfig();
  return config.methodologies[methodologyKey] || null;
}

// Get all methodologies
export function getAllMethodologies(): Record<string, Methodology> {
  const config = loadStrategiesConfig();
  return config.methodologies;
}

// Get bureau config
export function getBureauConfig(bureau: string): BureauConfig | null {
  const config = loadStrategiesConfig();
  const key = bureau.toLowerCase();
  // Own keys only: an id such as `constructor` names no bureau.
  return Object.hasOwn(config.bureaus, key) ? config.bureaus[key] : null;
}

// Get reason codes filtered by methodology
export function getReasonCodesForMethodology(methodology: string): ReasonCode[] {
  const config = loadStrategiesConfig();
  const allCodes: ReasonCode[] = [];
  
  for (const category of Object.values(config.reason_codes)) {
    for (const code of category) {
      if (code.methodology_fit.includes(methodology)) {
        allCodes.push(code);
      }
    }
  }
  
  return allCodes;
}

// Get all reason codes grouped by category
export function getAllReasonCodes(): ReasonCodeCategory {
  const config = loadStrategiesConfig();
  return config.reason_codes;
}

// Get flat list of all reason codes
export function getAllReasonCodesFlat(): ReasonCode[] {
  const config = loadStrategiesConfig();
  const allCodes: ReasonCode[] = [];
  
  for (const category of Object.values(config.reason_codes)) {
    allCodes.push(...category);
  }
  
  return allCodes;
}

// Get item type configuration
export function getItemTypeConfig(itemType: string): ItemTypeConfig | null {
  const config = loadStrategiesConfig();
  return config.item_types[itemType] || null;
}

// Get recommended methodology for item type
export function getRecommendedMethodology(itemType: string, round: number = 1): string {
  const itemConfig = getItemTypeConfig(itemType);
  if (itemConfig && itemConfig.recommended_methodologies.length > 0) {
    // For round 2+, prefer method_of_verification if available
    if (round >= 2 && itemConfig.recommended_methodologies.includes('method_of_verification')) {
      return 'method_of_verification';
    }
    return itemConfig.recommended_methodologies[0];
  }
  return 'factual'; // Default to factual
}

// Get outcomes configuration
export function getOutcomes(): DisputeOutcome[] {
  const config = loadStrategiesConfig();
  return config.outcomes;
}

// Clear caches (useful for development/testing)
export function clearConfigCache(): void {
  strategiesConfig = null;
}
