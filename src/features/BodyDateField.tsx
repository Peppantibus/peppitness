import { useId, useState } from 'react'
import { createPortal } from 'react-dom'
import { Icon } from '../components/Icon'
import { Modal } from '../components/Modal'
import { formatDate } from '../domain/dates'

const monthNames = Array.from({ length: 12 }, (_, index) =>
  formatDate(`2000-${String(index + 1).padStart(2, '0')}-01`, { month: 'long' }))
const weekdays = ['Lun', 'Mar', 'Mer', 'Gio', 'Ven', 'Sab', 'Dom']
const shortDate = { day: '2-digit', month: '2-digit', year: 'numeric' } as const
const monthKey = (year: number, month: number) => `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}`

function DateCalendar({ label, value, today, optional, onSelect, onClose }: {
  label: string; value: string; today: string; optional: boolean
  onSelect: (date: string) => void; onClose: () => void
}) {
  const initial = value || today
  const todayYear = Number(today.slice(0, 4))
  const todayMonth = Number(today.slice(5, 7))
  const [yearText, setYearText] = useState(initial.slice(0, 4))
  const [month, setMonth] = useState(Number(initial.slice(5, 7)))
  const year = Number(yearText)
  const validYear = year >= 1 && year <= todayYear
  const lastMonth = year === todayYear ? todayMonth : 12
  const shownMonth = Math.min(month, lastMonth)
  const firstDay = new Date(`${monthKey(year, shownMonth)}-01T12:00:00Z`)
  const offset = (firstDay.getUTCDay() + 6) % 7
  const lastDay = new Date(firstDay)
  lastDay.setUTCMonth(firstDay.getUTCMonth() + 1, 0)
  const days = validYear ? lastDay.getUTCDate() : 0
  const canGoBack = validYear && (year > 1 || shownMonth > 1)
  const canGoForward = validYear && (year < todayYear || shownMonth < todayMonth)
  const moveMonth = (step: number) => {
    const next = new Date(firstDay)
    next.setUTCMonth(next.getUTCMonth() + step)
    setYearText(String(next.getUTCFullYear()))
    setMonth(next.getUTCMonth() + 1)
  }

  return <Modal label={label} onClose={onClose} variant="sheet">
    <div className="body-date-calendar">
      <h2>{label}</h2>
      <div className="body-date-controls">
        <button type="button" className="icon-button" aria-label="Mese precedente" disabled={!canGoBack} onClick={() => moveMonth(-1)}><Icon name="back" size={20} /></button>
        <label><span className="sr-only">Mese</span><select value={shownMonth} onChange={event => setMonth(Number(event.target.value))}>
          {monthNames.map((name, index) => <option key={name} value={index + 1} disabled={index + 1 > lastMonth}>{name}</option>)}
        </select></label>
        <label><span className="sr-only">Anno</span><input inputMode="numeric" maxLength={4} value={yearText} aria-invalid={!validYear}
          onChange={event => { if (/^\d{0,4}$/.test(event.target.value)) setYearText(event.target.value) }} /></label>
        <button type="button" className="icon-button" aria-label="Mese successivo" disabled={!canGoForward} onClick={() => moveMonth(1)}><Icon name="arrow" size={20} /></button>
      </div>
      {validYear ? <div className="body-date-days" role="group" aria-label={`${monthNames[shownMonth - 1]} ${year}`}>
        {weekdays.map(day => <span className="body-date-weekday" key={day} aria-hidden="true">{day}</span>)}
        {Array.from({ length: offset }, (_, index) => <span key={index} aria-hidden="true" />)}
        {Array.from({ length: days }, (_, index) => {
          const date = `${monthKey(year, shownMonth)}-${String(index + 1).padStart(2, '0')}`
          return <button type="button" key={date} aria-label={formatDate(date, { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' })}
            aria-pressed={date === value} aria-current={date === today ? 'date' : undefined} disabled={date > today} onClick={() => onSelect(date)}>{index + 1}</button>
        })}
      </div> : <p className="field-help">Inserisci un anno tra 1 e {todayYear}.</p>}
      {((optional && value) || !optional) && <div className="body-date-actions">
        {optional ? <button type="button" className="text-button" onClick={() => onSelect('')}>Rimuovi data</button>
          : <button type="button" className="text-button" onClick={() => onSelect(today)}>Oggi</button>}
      </div>}
    </div>
  </Modal>
}

export function BodyDateField({ label, value, today, optional = false, onChange }: {
  label: string; value: string; today: string; optional?: boolean; onChange: (date: string) => void
}) {
  const [open, setOpen] = useState(false)
  const id = useId()
  return <div className="body-date-field">
    <span id={`${id}-label`}>{label}</span>
    <button className="body-date-trigger" type="button" aria-haspopup="dialog" aria-labelledby={`${id}-label ${id}-value`} onClick={() => setOpen(true)}>
      <span id={`${id}-value`}>{value ? formatDate(value, shortDate) : 'Scegli data'}</span>
      <Icon name="calendar" size={16} />
    </button>
    {open && createPortal(<DateCalendar label={label} value={value} today={today} optional={optional} onClose={() => setOpen(false)}
      onSelect={date => { onChange(date); setOpen(false) }} />, document.body)}
  </div>
}
