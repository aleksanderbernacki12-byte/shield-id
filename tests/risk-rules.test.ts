import { describe, it, expect } from 'vitest';
import { escalate, evaluateRisk, pdfMatchesFraudTool } from '../src/core/risk/rules';
import type { AiRiskAssessment, RiskSignals } from '../src/types';

const safeSignals: RiskSignals = {
  vendorIsNew: false,
  bankAccountKnown: true,
  bankAccountChanged: false,
  amountRatio: 1,
  pdfCreatorNew: false,
  pdfMatchesFraudTool: false,
  layoutPreviouslyBlocked: false,
  layoutReusedByOtherVendor: false,
};

const greenAi: AiRiskAssessment = { riskLevel: 'GREEN', riskScore: 0.1, reasoning: 'looks fine' };

describe('escalate', () => {
  it('returns the more severe level', () => {
    expect(escalate('GREEN', 'RED')).toBe('RED');
    expect(escalate('YELLOW', 'GREEN')).toBe('YELLOW');
    expect(escalate('RED', 'YELLOW')).toBe('RED');
  });
});

describe('pdfMatchesFraudTool', () => {
  it('matches design tools in Creator, case-insensitive', () => {
    expect(pdfMatchesFraudTool('Canva 2.4.109', undefined)).toBe(true);
    expect(pdfMatchesFraudTool('Figma', undefined)).toBe(true);
    expect(pdfMatchesFraudTool('Adobe InDesign 18.0', undefined)).toBe(true);
  });

  it('matches bare PDF libraries in Producer', () => {
    expect(pdfMatchesFraudTool(undefined, 'wkhtmltopdf 0.12.6')).toBe(true);
    expect(pdfMatchesFraudTool(undefined, 'TCPDF 6.6.2')).toBe(true);
    expect(pdfMatchesFraudTool(undefined, 'ReportLab PDF Library - www.reportlab.com')).toBe(true);
  });

  it('does not match legitimate accounting software', () => {
    expect(pdfMatchesFraudTool('Fortnox', 'Fortnox PDF-generator')).toBe(false);
    expect(pdfMatchesFraudTool('Microsoft Word', 'Microsoft Word')).toBe(false);
    expect(pdfMatchesFraudTool('Adobe Acrobat', 'Acrobat Distiller')).toBe(false);
  });
});

describe('evaluateRisk', () => {
  it('flags RED when the bank account changed, even if AI is GREEN', () => {
    const result = evaluateRisk({ ...safeSignals, bankAccountChanged: true }, greenAi);
    expect(result.riskLevel).toBe('RED');
  });

  it('flags RED when PDF metadata matches a fraud tool', () => {
    const result = evaluateRisk({ ...safeSignals, pdfMatchesFraudTool: true }, greenAi);
    expect(result.riskLevel).toBe('RED');
  });

  it('flags YELLOW on an amount spike above 300% of average', () => {
    const result = evaluateRisk({ ...safeSignals, amountRatio: 4 }, greenAi);
    expect(result.riskLevel).toBe('YELLOW');
  });

  it('flags YELLOW on a new (unflagged) PDF creator', () => {
    const result = evaluateRisk({ ...safeSignals, pdfCreatorNew: true }, greenAi);
    expect(result.riskLevel).toBe('YELLOW');
  });

  it('flags RED when the layout matches a previously blocked template (template abuse)', () => {
    const result = evaluateRisk({ ...safeSignals, layoutPreviouslyBlocked: true }, greenAi);
    expect(result.riskLevel).toBe('RED');
    expect(result.reasoning).toContain('previously BLOCKED');
  });

  it('flags YELLOW when the layout is reused by a different vendor', () => {
    const result = evaluateRisk({ ...safeSignals, layoutReusedByOtherVendor: true }, greenAi);
    expect(result.riskLevel).toBe('YELLOW');
    expect(result.reasoning).toContain('reused by a different vendor');
  });

  it('stays GREEN when everything matches history and AI is GREEN', () => {
    const result = evaluateRisk(safeSignals, greenAi);
    expect(result.riskLevel).toBe('GREEN');
  });

  it('escalates to the AI verdict when it is more severe than the rules', () => {
    const redAi: AiRiskAssessment = { riskLevel: 'RED', riskScore: 0.9, reasoning: 'suspicious' };
    const result = evaluateRisk(safeSignals, redAi);
    expect(result.riskLevel).toBe('RED');
    expect(result.aiRiskScore).toBe(0.9);
  });
});
