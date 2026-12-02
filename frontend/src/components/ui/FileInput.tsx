import React, { useId, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { cn } from '../../lib/utils';

export interface FileInputProps {
  label?: string;
  hint?: string;
  accept?: string;
  disabled?: boolean;
  className?: string;
  onChange?: (file: File | null) => void;
}

/**
 * FileInput — 文件选择控件，复用 App.css 的 .form-input 样式体系。
 * 选中后显示文件名，便于在表单中内联使用。
 *
 * id 口径同 Input：`useId()` 兜底（不从 label 派生，避免同页同 label 撞 id）。
 */
export default function FileInput({
  label,
  hint,
  accept,
  disabled,
  className,
  onChange
}: FileInputProps) {
  const reactId = useId();
  const { t } = useTranslation();
  const inputId = label ? `file-${reactId}` : undefined;
  const inputRef = useRef<HTMLInputElement>(null);
  const [fileName, setFileName] = useState<string>('');

  const handleChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0] ?? null;
    setFileName(file ? file.name : '');
    onChange?.(file);
  };

  return (
    <div className="form-group">
      {label && <label htmlFor={inputId}>{label}</label>}
      <input
        id={inputId}
        ref={inputRef}
        type="file"
        accept={accept}
        disabled={disabled}
        className="form-input"
        style={{ display: 'none' }}
        onChange={handleChange}
      />
      <button
        type="button"
        className={cn('btn btn-outline', className)}
        disabled={disabled}
        onClick={() => inputRef.current?.click()}
      >
        {fileName || t('选择文件')}
      </button>
      {hint && <span className="form-hint">{hint}</span>}
    </div>
  );
}