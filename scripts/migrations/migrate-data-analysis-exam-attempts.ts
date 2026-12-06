import {FieldValue, getFirestore, Timestamp} from "firebase-admin/firestore";
import {eventsCollectionName} from "../../src/app/secrets";
import {IeeeEvent} from "../../src/app/shared/models/event/event";
import {getEditionId} from "../../src/app/shared/models/event/data_analysis/inscription";
import {parseArgentineDate} from "../../src/app/shared/argentina-time";

// Moves the current edition from one exam per day to 7 attempts until a deadline, as agreed with education:
// - the exams (that close with the event) are extended a week: from 06/12/2026 23:59 to 13/12/2026 23:59
// - students that did not pass start over with their 7 attempts: their last exam is deleted
// - students that passed keep everything
// It can be run again: students that already used an attempt (examAttempts is set) are not touched
const expectedExamStart = parseArgentineDate('2026-11-30', '00:00');
const newEventLastDate = '2026-12-13';
const newEventLastTime = '23:59';
const batchSize = 400;

export const migrateDataAnalysisExamAttempts = async () => {
    const db = getFirestore();
    const eventRef = db.collection(eventsCollectionName).doc(IeeeEvent.DATA_ANALYSIS);
    const event = (await eventRef.get()).data();
    if (!event) throw new Error(`migrateDataAnalysisExamAttempts failed: ${IeeeEvent.DATA_ANALYSIS} does not exist`);

    const examStart = (event.examStartDate as Timestamp | undefined)?.toDate();
    if (examStart?.getTime() !== expectedExamStart.getTime()) {
        throw new Error(`migrateDataAnalysisExamAttempts failed: examStartDate is ${examStart?.toISOString()}, `
            + `expected ${expectedExamStart.toISOString()}`);
    }

    const eventDate = event.dates?.EVENT;
    const inscriptionDate = event.dates?.INSCRIPTION;
    if (eventDate?.status !== 'CONFIRMED' || !eventDate.lastDate || inscriptionDate?.status !== 'CONFIRMED') {
        throw new Error('migrateDataAnalysisExamAttempts failed: the event and the inscription must be confirmed, '
            + 'and the event must be a period');
    }

    console.log(`EVENT termina el ${eventDate.lastDate} ${eventDate.lastTime}, pasa a ${newEventLastDate} ${newEventLastTime}`);
    await eventRef.update({
        'dates.EVENT.lastDate': newEventLastDate,
        'dates.EVENT.lastTime': newEventLastTime
    });

    const editionId = getEditionId(parseArgentineDate(inscriptionDate.date, inscriptionDate.time));
    const students = await eventRef.collection('editions').doc(editionId).collection('students').get();

    let passed = 0;
    let alreadyMigrated = 0;
    const toReset = students.docs.filter(student => {
        const data = student.data();
        if (data.passedCourse === true) {
            passed++;
            return false;
        }
        if (data.examAttempts !== undefined) {
            alreadyMigrated++;
            return false;
        }
        return true;
    });

    for (let i = 0; i < toReset.length; i += batchSize) {
        const batch = db.batch();
        toReset.slice(i, i + batchSize).forEach(student => batch.update(student.ref, {currentExam: FieldValue.delete()}));
        await batch.commit();
    }

    console.log(`Edición ${editionId}: ${students.size} alumnos, ${passed} aprobados sin cambios, `
        + `${alreadyMigrated} que ya usaron intentos sin cambios, ${toReset.length} reiniciados`);
};
