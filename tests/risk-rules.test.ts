import { describe, it, expect } from 'vitest';
import {
  detectDuplicateFactor,
  escalate,
  evaluateRisk,
  pdfMatchesFraudTool,
  stripSeparators,
} from '../src/core/risk/rules';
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

  it('emits structured risk_factors with stable codes', () => {
    const result = evaluateRisk({ ...safeSignals, bankAccountChanged: true }, greenAi);
    expect(result.riskFactors).toEqual([
      expect.objectContaining({ code: 'NEW_BANKGIRO_DETECTED', severity: 'RED' }),
    ]);
  });

  describe('no-AI (deterministic) scoring', () => {
    it('scores from the rules alone when no AI verdict is given', () => {
      const clean = evaluateRisk(safeSignals);
      expect(clean.riskLevel).toBe('GREEN');
      expect(clean.aiRiskScore).toBe(0);
      expect(clean.riskFactors).toEqual([]);

      const red = evaluateRisk({ ...safeSignals, bankAccountChanged: true });
      expect(red.riskLevel).toBe('RED');
      expect(red.aiRiskScore).toBe(0.9);
    });
  });

  describe('AI semantic merge', () => {
    it('merges the AI riskFactors and escalates to the AI level', () => {
      const ai: AiRiskAssessment = {
        riskLevel: 'RED',
        riskFactors: [
          { code: 'LOOKALIKE_BRAND', description: 'Liknar Bolagsverket.' },
        ],
        reasoning: 'Lookalike.',
      };

      const result = evaluateRisk(safeSignals, ai);

      expect(result.riskLevel).toBe('RED');
      expect(result.riskFactors).toEqual([
        expect.objectContaining({ code: 'LOOKALIKE_BRAND', severity: 'RED' }),
      ]);
    });

    it('derives aiRiskScore from the final level when the AI omits a score', () => {
      const ai: AiRiskAssessment = {
        riskLevel: 'YELLOW',
        riskFactors: [{ code: 'VAGUE_LINE_ITEMS', description: 'Vagt.' }],
        reasoning: 'Vagt.',
      };

      const result = evaluateRisk(safeSignals, ai);

      expect(result.riskLevel).toBe('YELLOW');
      expect(result.aiRiskScore).toBe(0.5);
    });

    it('keeps both deterministic and AI factors', () => {
      const ai: AiRiskAssessment = {
        riskLevel: 'YELLOW',
        riskFactors: [{ code: 'VAGUE_LINE_ITEMS', description: 'Vagt.' }],
        reasoning: 'Vagt.',
      };

      const result = evaluateRisk(
        { ...safeSignals, bankAccountChanged: true },
        ai,
      );

      // Deterministic RED bankgiro wins the level; both factor sets persist.
      expect(result.riskLevel).toBe('RED');
      const codes = result.riskFactors.map((factor) => factor.code);
      expect(codes).toContain('NEW_BANKGIRO_DETECTED');
      expect(codes).toContain('VAGUE_LINE_ITEMS');
    });
  });
});

describe('stripSeparators', () => {
  it('removes spaces and dashes', () => {
    expect(stripSeparators('INV-100')).toBe('INV100');
    expect(stripSeparators('1234 5678-9')).toBe('123456789');
  });
});

describe('detectDuplicateFactor', () => {
  const current = { externalInvoiceId: 'INV-100', amount: 12400 };

  it('returns null when nothing matches', () => {
    expect(
      detectDuplicateFactor(current, [
        { external_invoice_id: 'INV-200', amount: 999 },
      ]),
    ).toBeNull();
  });

  it('flags a duplicate on an exact amount match', () => {
    const factor = detectDuplicateFactor(current, [
      { external_invoice_id: 'INV-OLD', amount: 12400 },
    ]);
    expect(factor).toMatchObject({ code: 'SUSPECTED_DUPLICATE', severity: 'YELLOW' });
  });

  it('flags a duplicate on a normalized invoice-number match', () => {
    const factor = detectDuplicateFactor(current, [
      { external_invoice_id: 'INV100', amount: 1 },
    ]);
    expect(factor?.code).toBe('SUSPECTED_DUPLICATE');
  });

  it('ignores null amounts', () => {
    expect(
      detectDuplicateFactor(current, [
        { external_invoice_id: 'INV-200', amount: null },
      ]),
    ).toBeNull();
  });
});
