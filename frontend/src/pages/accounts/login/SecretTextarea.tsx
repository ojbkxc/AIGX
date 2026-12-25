import { useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import Button from '../../../components/ui/Button';

export default function SecretTextarea({
  id,
  value,
  placeholder,
  disabled,
  required,
  allowKeyFile,
  onChange,
}: {
  id?: string;
  value: string;
  placeholder?: string;
  disabled?: boolean;
  required?: boolean;
  allowKeyFile?: boolean;
  onChange: (next: string) => void;
}) {
  const { t } = useTranslation();
  const [revealed, setRevealed] = useState(false);
  const fileRef = useRef<HTMLInputElement | null>(null);

  const loadFile = async (file: File | undefined) => {
    if (!file) return;
    const text = await file.text();
    onChange(text);
  };

  return (
    <div className="pa-secret-textarea">
      <textarea
        id={id}
        className={`pa-input pa-secret-textarea-input${revealed ? '' : ' pa-masked-text'}`}
        rows={4}
        autoComplete="off"
        spellCheck={false}
        required={required}
        disabled={disabled}
        placeholder={placeholder}
        value={value}
        onChange={event => onChange(event.currentTarget.value)}
      />
      <div className="pa-secret-textarea-actions">
        <Button size="sm" variant="ghost" disabled={disabled} onClick={() => setRevealed(v => !v)}>
          {revealed ? t('隐藏') : t('显示')}
        </Button>
        {allowKeyFile && (
          <>
            <input
              ref={fileRef}
              type="file"
              accept=".pem,.key,.pub,.txt"
              hidden
              onChange={event => {
                void loadFile(event.currentTarget.files?.[0]);
                event.currentTarget.value = '';
              }}
            />
            <Button size="sm" variant="ghost" disabled={disabled} onClick={() => fileRef.current?.click()}>
              {t('从密钥文件载入')}
            </Button>
          </>
        )}
      </div>
    </div>
  );
}
