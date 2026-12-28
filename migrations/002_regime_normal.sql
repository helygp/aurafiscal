-- O regime normal (Presumido/Real) é aceito pela validação desde 11fe9c6, mas o CHECK da 001 ainda barrava no banco.
ALTER TABLE companies DROP CONSTRAINT IF EXISTS companies_tax_regime_check;
ALTER TABLE companies ADD CONSTRAINT companies_tax_regime_check CHECK (tax_regime IN ('simples','mei','presumido','real'));
