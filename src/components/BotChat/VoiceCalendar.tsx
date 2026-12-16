import React, { useEffect, useState } from 'react';
import { ScrollView, StyleSheet, Text, View } from 'react-native';
import dayjs from 'dayjs';
import { useTranslation } from 'react-i18next';
import CalendarGrid from '../Calendar/CalendarGrid';
import { getAllTasks, type Task } from '../../services/taskService';
import eventEmitter, { EVENTS } from '../../utils/eventEmitter';

/** Read-only calendar inside the voice modal so it never opens another recorder/modal. */
export default function VoiceCalendar() {
  const { t } = useTranslation();
  const [day, setDay] = useState(() => dayjs().format('YYYY-MM-DD'));
  const [tasks, setTasks] = useState<Task[]>([]);
  const [loading, setLoading] = useState(true);
  useEffect(() => {
    let active = true;
    const useTasks = (items: Task[]) => {
      if (active) {
        setTasks(items.filter(item => item.status === 'In sospeso'));
        setLoading(false);
      }
    };
    const sync = ({ tasks: synced }: { tasks: Task[] }) => useTasks(synced);
    eventEmitter.on(EVENTS.TASKS_SYNCED, sync);
    getAllTasks().then(items => useTasks(Array.isArray(items) ? items : []))
      .catch(() => { if (active) setLoading(false); });
    return () => {
      active = false;
      eventEmitter.off(EVENTS.TASKS_SYNCED, sync);
    };
  }, []);

  const dayTasks = tasks.filter(task => task.end_time && dayjs(task.end_time).format('YYYY-MM-DD') === day);
  return (
    <ScrollView style={styles.scroll}>
      <CalendarGrid tasks={tasks} selectedDate={day} onSelectDate={setDay}
        onPreviousMonth={() => setDay(current => dayjs(current).subtract(1, 'month').startOf('month').format('YYYY-MM-DD'))}
        onNextMonth={() => setDay(current => dayjs(current).add(1, 'month').startOf('month').format('YYYY-MM-DD'))} />
      {dayTasks.map(task => (
        <View style={styles.row} key={task.task_id}>
          <Text style={styles.task}>{task.title}</Text>
          <Text style={styles.time}>{dayjs(task.end_time).format('HH:mm')}</Text>
        </View>
      ))}
      {!loading && dayTasks.length === 0 && <Text style={styles.time}>{t('voiceSession.noTasks')}</Text>}
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  scroll: { flex: 1, marginTop: 12 },
  row: { flexDirection: 'row', justifyContent: 'space-between', gap: 12, paddingVertical: 12, borderBottomWidth: 1, borderColor: '#ececf0' },
  task: { flex: 1, fontWeight: '600', color: '#17171c' },
  time: { color: '#545665' },
});
