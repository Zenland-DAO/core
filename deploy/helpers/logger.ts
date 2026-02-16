/**
 * @file Logging utilities for deployment scripts
 * @description Single Responsibility: Only handles console output formatting
 *              DRY: Centralized logging functions
 */

// ═══════════════════════════════════════════════════════════════════════════════════════
//                                    COLORS
// ═══════════════════════════════════════════════════════════════════════════════════════

const colors = {
  reset: "\x1b[0m",
  bright: "\x1b[1m",
  dim: "\x1b[2m",
  red: "\x1b[31m",
  green: "\x1b[32m",
  yellow: "\x1b[33m",
  blue: "\x1b[34m",
  magenta: "\x1b[35m",
  cyan: "\x1b[36m",
  white: "\x1b[37m",
};

// ═══════════════════════════════════════════════════════════════════════════════════════
//                                    LOGGER
// ═══════════════════════════════════════════════════════════════════════════════════════

/**
 * Logger utility for deployment scripts
 * Provides consistent, colorful console output
 */
export const logger = {
  /**
   * Print a divider line
   */
  divider(): void {
    console.log(
      `${colors.dim}═══════════════════════════════════════════════════════════════════════════════${colors.reset}`
    );
  },

  /**
   * Print a header (used for major sections)
   */
  header(message: string): void {
    console.log();
    this.divider();
    console.log(`${colors.bright}${colors.cyan}  ${message}${colors.reset}`);
    this.divider();
    console.log();
  },

  /**
   * Print a sub-header
   */
  subheader(message: string): void {
    console.log();
    console.log(`${colors.bright}${colors.blue}▸ ${message}${colors.reset}`);
    console.log();
  },

  /**
   * Print an info message
   */
  info(message: string): void {
    console.log(`${colors.cyan}ℹ${colors.reset} ${message}`);
  },

  /**
   * Print a success message
   */
  success(message: string): void {
    console.log(`${colors.green}✓${colors.reset} ${message}`);
  },

  /**
   * Print a warning message
   */
  warn(message: string): void {
    console.log(`${colors.yellow}⚠${colors.reset} ${message}`);
  },

  /**
   * Print an error message
   */
  error(message: string): void {
    console.log(`${colors.red}✗${colors.reset} ${message}`);
  },

  /**
   * Print a step in a process
   */
  step(stepNumber: number, total: number, message: string): void {
    const progress = `[${stepNumber}/${total}]`;
    console.log(
      `${colors.dim}${progress}${colors.reset} ${colors.white}${message}${colors.reset}`
    );
  },

  /**
   * Print deployment details
   */
  deployment(contractName: string, address: string, txHash?: string): void {
    console.log(
      `${colors.green}✓${colors.reset} ${colors.bright}${contractName}${colors.reset}`
    );
    console.log(`  ${colors.dim}Address:${colors.reset} ${colors.cyan}${address}${colors.reset}`);
    if (txHash) {
      console.log(`  ${colors.dim}TxHash:${colors.reset}  ${colors.dim}${txHash}${colors.reset}`);
    }
    console.log();
  },

  /**
   * Print configuration action
   */
  config(action: string, details?: string): void {
    console.log(
      `${colors.magenta}◉${colors.reset} ${action}${details ? `: ${colors.dim}${details}${colors.reset}` : ""}`
    );
  },

  /**
   * Print a key-value pair
   */
  keyValue(key: string, value: string): void {
    console.log(`  ${colors.dim}${key}:${colors.reset} ${value}`);
  },

  /**
   * Print skip message (for already completed steps)
   */
  skip(message: string): void {
    console.log(`${colors.yellow}○${colors.reset} ${colors.dim}${message} (skipped)${colors.reset}`);
  },

  /**
   * Print waiting message
   */
  wait(message: string): void {
    console.log(`${colors.dim}⏳ ${message}...${colors.reset}`);
  },

  /**
   * Print link to explorer
   */
  explorerLink(explorerUrl: string, address: string, type: "address" | "tx" = "address"): void {
    if (explorerUrl) {
      const url = `${explorerUrl}/${type}/${address}`;
      console.log(`  ${colors.dim}Explorer:${colors.reset} ${colors.cyan}${url}${colors.reset}`);
    }
  },

  /**
   * Print a table row
   */
  tableRow(cols: string[], widths: number[]): void {
    const row = cols
      .map((col, i) => col.padEnd(widths[i] || 20))
      .join(" │ ");
    console.log(`  ${row}`);
  },

  /**
   * Print table separator
   */
  tableSeparator(widths: number[]): void {
    const sep = widths.map((w) => "─".repeat(w)).join("─┼─");
    console.log(`  ${sep}`);
  },

  /**
   * Print a summary table of deployed contracts
   */
  summary(
    contracts: Array<{ name: string; address: string; verified: boolean }>,
    explorerUrl: string
  ): void {
    this.header("DEPLOYMENT SUMMARY");

    const widths = [25, 44, 10];
    this.tableRow(["Contract", "Address", "Verified"], widths);
    this.tableSeparator(widths);

    for (const contract of contracts) {
      const verified = contract.verified
        ? `${colors.green}Yes${colors.reset}`
        : `${colors.yellow}No${colors.reset}`;
      this.tableRow([contract.name, contract.address, verified], widths);
    }

    console.log();

    if (explorerUrl) {
      this.info(`View on explorer: ${explorerUrl}`);
    }
  },
};

export default logger;
