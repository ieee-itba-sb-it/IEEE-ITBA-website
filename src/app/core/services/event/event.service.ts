import {Injectable} from '@angular/core';
import {
    Event,
    EventDate,
    EventDoc,
    EventStatus,
    IeeeEvent,
    sortedEventDates
} from '../../../shared/models/event/event';
import {
    collection,
    CollectionReference,
    deleteDoc,
    doc,
    DocumentReference,
    Firestore,
    getCountFromServer,
    getDoc,
    getDocs,
    increment,
    limit,
    orderBy,
    query,
    Query,
    QueryConstraint,
    QueryDocumentSnapshot, runTransaction, serverTimestamp,
    setDoc,
    startAfter,
    updateDoc,
    where
} from '@angular/fire/firestore';
import {eventsCollectionName} from "../../../secrets";
import {catchError, forkJoin, from, map, Observable, of, switchMap, take, throwError, timeInterval} from "rxjs";
import {UserService} from "../user/user.service";
import {
    getArgentineDate,
    getArgentineTime,
    parseArgentineDate
} from "../../../shared/argentina-time";
import {
    Answer,
    areExamsOpen,
    DATA_ANALYSIS_DEFAULT_PASSING_SCORE,
    DATA_ANALYSIS_EXAM_ATTEMPTS,
    DataAnalysisExamState,
    DataAnalysisStudentsPage,
    DataAnalysisStudentsSummary,
    DataAnalysisUser,
    ExamAccess,
    ExamsClosedError,
    ExamsPeriod,
    getExamAttempts,
    getExamsEnd,
    getLastExam,
    getStudentStatus,
    Question,
    QuestionDraft,
    QuestionImage,
    StudentStatus,
    UserExam
} from "../../../shared/models/event/data_analysis/exams";
import {StorageService} from "../storage/storage.service";
import {AuthService} from "../authorization/auth.service";
import {IEEEuser} from "../../../shared/models/ieee-user/ieee-user";
import {
    AlreadyEnrolledError,
    DataAnalysisEditions,
    DataAnalysisInscription,
    DataAnalysisInscriptionStatus,
    DataAnalysisMetrics,
    getEditionId,
    getInscriptionMetricValues,
    InscriptionClosedError
} from "../../../shared/models/event/data_analysis/inscription";

@Injectable({
    providedIn: 'root'
})
export class EventService {
    private static readonly collectionName = eventsCollectionName;
    private readonly collection: CollectionReference;

    constructor(
        private afs: Firestore,
        private userService: UserService,
        private authService: AuthService,
        private storageService: StorageService
    ) {
        this.collection = collection(this.afs, EventService.collectionName);
    }

    private mapEventDocDates(eventDoc: EventDoc): Event['dates'] {
        const dates: Event['dates'] = {} as Event['dates'];
        for (const date of Object.values(EventDate)) {
            const eventDocDate = eventDoc.dates?.[date];
            if (!eventDocDate || eventDocDate.status === EventStatus.UNSCHEDULED) {
                dates[date] = {
                    status: EventStatus.UNSCHEDULED
                };
            } else if (eventDocDate.status === EventStatus.CONFIRMED) {
                const isoDate = eventDocDate.date;
                const time = eventDocDate.time;
                const dateVal = parseArgentineDate(isoDate, time);
                if (eventDocDate.lastDate) {
                    const isoLastDate = eventDocDate.lastDate;
                    const lastTime = eventDocDate.lastTime;
                    dates[date] = {
                        status: EventStatus.CONFIRMED,
                        date: dateVal,
                        isPeriod: true,
                        lastDate: parseArgentineDate(isoLastDate, lastTime)
                    };
                } else {
                    dates[date] = {
                        status: EventStatus.CONFIRMED,
                        date: dateVal,
                        isPeriod: false
                    };
                }
            } else if (eventDocDate.status === EventStatus.TENTATIVE) {
                dates[date] = {
                    status: EventStatus.TENTATIVE,
                    month: parseInt(eventDocDate.month as any, 10)
                }
            } else if (eventDocDate.status === EventStatus.UPCOMING) {
                dates[date] = {
                    status: EventStatus.UPCOMING,
                    year: parseInt(eventDocDate.year as any, 10)
                }
            } else {
                dates[date] = {
                    status: EventStatus.UNSCHEDULED
                }
            }
        }
        return dates;
    }

    private mapEventDoc(eventSnapshot: QueryDocumentSnapshot<EventDoc>): Event {
        const eventDoc: EventDoc = eventSnapshot.data();
        return {
            ...eventDoc,
            id: eventSnapshot.id as IeeeEvent,
            dates: this.mapEventDocDates.bind(this)(eventDoc),
            inscriptionLink: eventDoc.inscriptionLink || null,
            spectatorInscriptionEnabled: eventDoc.spectatorInscriptionEnabled ?? false,
            spectatorInscriptionLink: eventDoc.spectatorInscriptionLink || null
        };
    }

    private getEventsByQuery(query: Query, operation: string): Observable<Event[]> {
        return from(getDocs(query)).pipe(
            map((data) => data.docs.map(this.mapEventDoc.bind(this)) as Event[]),
            catchError((err) => {
                console.error(`${operation} failed: ${err}`);
                return of([]);
            })
        );
    }

    public getAllEvents(operation: string = "getAllEvents"): Observable<Event[]> {
        return this.getEventsByQuery(query(this.collection), operation);
    }

    private isEventDateUpcoming(eventDate: Event['dates'][EventDate]): boolean {
        const now = new Date();
        if (eventDate.status === EventStatus.CONFIRMED) {
            return eventDate.date >= now || (eventDate.isPeriod && eventDate.lastDate >= now);
        }
        if (eventDate.status === EventStatus.TENTATIVE) {
            return eventDate.month >= now.getUTCMonth();
        }
        if (eventDate.status === EventStatus.UPCOMING) {
            return eventDate.year >= now.getUTCFullYear();
        }
        return false;
    }

    public getUpcomingEventDate(event: Event): EventDate | null {
        for (const eventDate of sortedEventDates) {
            if (this.isEventDateUpcoming.bind(this)(event.dates[eventDate])) {
                return eventDate;
            }
        }
        return null;
    }

    private filterUpcomingEvents(event: Event): boolean {
        return this.getUpcomingEventDate.bind(this)(event) !== null;
    }

    private getFakeDate(eventDate: Event['dates'][EventDate]): Date {
        if (eventDate.status === EventStatus.CONFIRMED) {
            const now = new Date();
            if (eventDate.isPeriod && eventDate.date < now) {
                return eventDate.lastDate;
            }
            return eventDate.date;
        }
        if (eventDate.status === EventStatus.TENTATIVE) {
            // The last day of the month
            const today = new Date();
            return new Date(Date.UTC(today.getUTCFullYear(), eventDate.month + 1, 0));
        }
        if (eventDate.status === EventStatus.UPCOMING) {
            // The last day of the year
            return new Date(eventDate.year, 11, 31);
        }
        return null;
    }

    private sortEvents(event1: Event, event2: Event): number {
        const event1UpcomingDate = this.getUpcomingEventDate(event1);
        const event2UpcomingDate = this.getUpcomingEventDate(event2);
        if (event1UpcomingDate === null) {
            if (event2UpcomingDate === null) {
                return 0;
            }
            return -1;
        } else if (event2UpcomingDate === null) {
            return 1;
        }
        const event1Date = event1.dates[event1UpcomingDate];
        const event2Date = event2.dates[event2UpcomingDate];
        const event1FakeDate = this.getFakeDate(event1Date);
        const event2FakeDate = this.getFakeDate(event2Date);
        return event1FakeDate.getTime() - event2FakeDate.getTime();
    }

    public getUpcomingEvents(): Observable<Event[]> {
        return this.getAllEvents("getUpcomingEvents").pipe(
            map((events: Event[]) => events
                .filter(this.filterUpcomingEvents.bind(this))
                .sort(this.sortEvents.bind(this))
            )
        );
    }

    public isEventDateCurrent(eventDate: Event['dates'][EventDate]): boolean {
        const today = new Date();
        if (eventDate.status === EventStatus.CONFIRMED) {
            if (eventDate.isPeriod) {
                return eventDate.date.getTime() <= today.getTime() && eventDate.lastDate.getTime() >= today.getTime();
            }
            return eventDate.date.getTime() === today.getTime();
        }
        if (eventDate.status === EventStatus.TENTATIVE) {
            return eventDate.month === today.getUTCMonth();
        }
        if (eventDate.status === EventStatus.UPCOMING) {
            return eventDate.year === today.getUTCFullYear();
        }
        return false;
    }

    public hasEventDateEnded(eventDate: Event['dates'][EventDate]): boolean {
        const today = new Date();
        if (eventDate.status === EventStatus.CONFIRMED) {
            return eventDate.date.getTime() < today.getTime() && (!eventDate.isPeriod || eventDate.lastDate.getTime() < today.getTime());
        }
        if (eventDate.status === EventStatus.TENTATIVE) {
            return eventDate.month < today.getUTCMonth();
        }
        if (eventDate.status === EventStatus.UPCOMING) {
            return eventDate.year < today.getUTCFullYear();
        }
        return false;
    }

    getRasEvents(): Observable<Event[]> {
        return this.getEventsByQuery(query(this.collection, where('isRasEvent', '==', true)), 'getRasEvents');
    }

    getEvent(eventId: IeeeEvent): Observable<Event | null> {
        return from(getDoc(doc(this.afs, EventService.collectionName, eventId)))
            .pipe(map((data: QueryDocumentSnapshot<EventDoc>) => this.mapEventDoc(data)))
            .pipe(catchError((err) => {
                console.error(`getEvent ${eventId} failed: ${err}`);
                return of(null);
            }));
    }

    updateEvent(event: Event): Observable<boolean> {
        return this.userService.isCurrentUserAdmin().pipe(take(1), switchMap((isAdmin) => {
            if (!isAdmin) {
                console.error('updateEvent failed: user is not admin');
                return of(false);
            }
            try {
                const eventDoc = this.mapEvent.bind(this)(event);
                return from(updateDoc(doc(this.afs, EventService.collectionName, event.id), eventDoc))
                    .pipe(map(() => true))
                    .pipe(catchError((error) => {
                        console.error(`updateEvent ${event.id} failed: ${error}`);
                        return of(false)
                    }));
            } catch (error) {
                console.error(`updateEvent ${event.id} failed: ${error}`);
                return of(false);
            }
        }));
    }

    private mapEventDates(event: Event): EventDoc['dates'] {
        const now = new Date();
        const dates: EventDoc['dates'] = {} as EventDoc['dates'];
        for (const date in event.dates) {
            if (event.dates[date].status === EventStatus.CONFIRMED) {
                if (event.dates[date].date === null) {
                    throw new Error(`updateEventDocDates failed: date ${date} is null`);
                }
                if (!event.dates[date].isPeriod && event.dates[date].date < now) {
                    throw new Error(`updateEventDocDates failed: date ${date} is in the past`);
                }
                dates[date] = {
                    status: EventStatus.CONFIRMED,
                    date: getArgentineDate(event.dates[date].date),
                    time: getArgentineTime(event.dates[date].date)
                }
                if (event.dates[date].isPeriod) {
                    if (event.dates[date].lastDate === null) {
                        throw new Error(`updateEventDocDates failed: lastDate ${date} is null`);
                    }
                    if (event.dates[date].lastDate < event.dates[date].date) {
                        throw new Error(`updateEventDocDates failed: lastDate ${date} is before date`);
                    }
                    dates[date].lastDate = getArgentineDate(event.dates[date].lastDate);
                    dates[date].lastTime = getArgentineTime(event.dates[date].lastDate);
                }
            } else if (event.dates[date].status === EventStatus.TENTATIVE) {
                if (event.dates[date].month === null) {
                    throw new Error(`updateEventDocDates failed: month ${date} is null`);
                }
                if (event.dates[date].month > 11) {
                    throw new Error(`updateEventDocDates failed: month ${event.dates[date].month} is invalid`);
                }
                if (event.dates[date].month < now.getUTCMonth()) {
                    throw new Error(`updateEventDocDates failed: month ${event.dates[date].month} is in the past`);
                }
                dates[date] = {
                    status: EventStatus.TENTATIVE,
                    month: event.dates[date].month
                }
            } else if (event.dates[date].status === EventStatus.UPCOMING) {
                if (event.dates[date].year === null) {
                    throw new Error(`updateEventDocDates failed: year ${date} is null`);
                }
                if (event.dates[date].year < now.getUTCFullYear()) {
                    throw new Error(`updateEventDocDates failed: year ${event.dates[date].year} is in the past`);
                }
                dates[date] = {
                    status: EventStatus.UPCOMING,
                    year: event.dates[date].year
                }
            } else {
                dates[date] = {
                    status: EventStatus.UNSCHEDULED
                }
            }
        }
        return dates;
    }

    private mapEvent(event: Event): EventDoc {
        const dates = this.mapEventDates.bind(this)(event);
        return {
            ...event,
            dates,
            inscriptionLink: event.inscriptionLink?.trim() || null,
            spectatorInscriptionEnabled: event.spectatorInscriptionEnabled ?? false,
            spectatorInscriptionLink: event.spectatorInscriptionLink?.trim() || null
        }
    }

    // DATA_ANALYSIS SECTION

    private static readonly dataAnalysisDocumentName = "DATA_ANALYSIS";
    private static readonly questionsCollectionName = "questions";
    private static readonly editionsCollectionName = "editions";
    private static readonly studentsCollectionName = "students";
    private static readonly metricsCollectionName = "metrics";
    private static readonly metricsSummaryDocumentName = "summary";
    private static readonly questionImagesFolder = "data-analysis/questions";

    public getEditionId(event: Event | null): string | null {
        const inscriptionDate = event?.dates?.[EventDate.INSCRIPTION];
        return inscriptionDate?.status === EventStatus.CONFIRMED ? getEditionId(inscriptionDate.date) : null;
    }

    private getCurrentDataAnalysisEditionId(): Observable<string | null> {
        return this.getEvent(IeeeEvent.DATA_ANALYSIS).pipe(
            take(1),
            map(event => this.getEditionId(event))
        );
    }

    private getDataAnalysisEditionsRef(): CollectionReference {
        return collection(
            this.afs,
            EventService.collectionName,
            EventService.dataAnalysisDocumentName,
            EventService.editionsCollectionName
        );
    }

    private getDataAnalysisQuestionsRef(): CollectionReference {
        return collection(
            this.afs,
            EventService.collectionName,
            EventService.dataAnalysisDocumentName,
            EventService.questionsCollectionName
        );
    }

    private getDataAnalysisQuestionRef(id: number): DocumentReference {
        return doc(this.getDataAnalysisQuestionsRef(), id.toString());
    }

    private getDataAnalysisStudentsRef(editionId: string): CollectionReference {
        return collection(
            this.afs,
            EventService.collectionName,
            EventService.dataAnalysisDocumentName,
            EventService.editionsCollectionName,
            editionId,
            EventService.studentsCollectionName
        );
    }

    private getDataAnalysisStudentRef(editionId: string, email: string): DocumentReference {
        return doc(this.getDataAnalysisStudentsRef(editionId), email);
    }

    private getDataAnalysisMetricsRef(editionId: string): DocumentReference {
        return doc(
            this.afs,
            EventService.collectionName,
            EventService.dataAnalysisDocumentName,
            EventService.editionsCollectionName,
            editionId,
            EventService.metricsCollectionName,
            EventService.metricsSummaryDocumentName
        );
    }

    public getDataAnalysisEditionStudentCount(editionId: string): Observable<number> {
        return from(getCountFromServer(this.getDataAnalysisStudentsRef(editionId))).pipe(
            map(snapshot => snapshot.data().count)
        );
    }

    private getDataAnalysisStudent(editionId: string, email: string): Observable<DataAnalysisUser | null> {
        return from(getDoc(this.getDataAnalysisStudentRef(editionId, email))).pipe(
            map(snap => snap.exists() ? snap.data() as DataAnalysisUser : null)
        );
    }

    // Creates the student and adds the anonymous answers to the edition metrics in a single transaction,
    // so a student is never counted twice nor left without their metrics
    public enrollInDataAnalysis(inscription: DataAnalysisInscription): Observable<void> {
        return this.getEvent(IeeeEvent.DATA_ANALYSIS).pipe(
            take(1),
            switchMap(event => {
                const editionId = this.getEditionId(event);
                if (!editionId || !this.isInscriptionOpen(event)) {
                    return throwError(() => new InscriptionClosedError());
                }
                if (!inscription.consents.termsAccepted) {
                    return throwError(() => new Error('enrollInDataAnalysis failed: terms and conditions not accepted'));
                }

                const editionRef = doc(this.getDataAnalysisEditionsRef(), editionId);
                const studentRef = this.getDataAnalysisStudentRef(editionId, inscription.email);
                const metricsRef = this.getDataAnalysisMetricsRef(editionId);

                return from(runTransaction(this.afs, async transaction => {
                    const studentSnap = await transaction.get(studentRef);
                    if (studentSnap.exists()) throw new AlreadyEnrolledError();

                    // The edition document lets admins list the editions without reading their students
                    transaction.set(editionRef, {id: editionId}, {merge: true});
                    transaction.set(studentRef, this.buildDataAnalysisStudent(inscription, editionId));
                    transaction.set(metricsRef, this.buildDataAnalysisMetricsIncrements(inscription), {merge: true});
                }));
            })
        );
    }

    private buildDataAnalysisStudent(inscription: DataAnalysisInscription, editionId: string) {
        const {personal, consents, interests} = inscription;
        return {
            email: inscription.email,
            edition: editionId,
            firstName: personal.firstName,
            lastName: personal.lastName,
            enrolledAt: serverTimestamp(),
            termsAcceptedAt: serverTimestamp(),
            sponsorDataSharing: consents.sponsorDataSharing,
            ...(consents.sponsorDataSharing && interests.linkedin && {linkedin: interests.linkedin}),
            passedCourse: false
        };
    }

    // With merge, an empty map would replace the stored one and wipe its counters, which is why
    // getInscriptionMetricValues leaves out the fields without values
    private buildDataAnalysisMetricsIncrements(inscription: DataAnalysisInscription) {
        const metricValues = getInscriptionMetricValues(inscription);
        const counters = Object.keys(metricValues).reduce((result, field) => ({
            ...result,
            [field]: metricValues[field].reduce((fieldCounters, value) => ({...fieldCounters, [value]: increment(1)}), {})
        }), {});

        return {total: increment(1), ...counters};
    }

    // Editions with at least one student plus the current one (which may have none yet), most recent first.
    // Only the edition documents are read, not their students
    public getDataAnalysisEditions(): Observable<DataAnalysisEditions> {
        return forkJoin({
            snapshot: from(getDocs(this.getDataAnalysisEditionsRef())),
            current: this.getCurrentDataAnalysisEditionId()
        }).pipe(
            map(({snapshot, current}) => {
                const editionIds = snapshot.docs.map(edition => edition.id);
                const editions = Array.from(new Set(current ? [...editionIds, current] : editionIds))
                    .sort((a, b) => b.localeCompare(a));
                return {editions, current};
            })
        );
    }

    // How many students of an edition are in each status, with count queries instead of reading the students.
    // It also says whether the exams are open, which the pages need to give each student their status
    public getDataAnalysisStudentsSummary(editionId: string): Observable<DataAnalysisStudentsSummary> {
        const passedQuery = query(this.getDataAnalysisStudentsRef(editionId), where('passedCourse', '==', true));
        return forkJoin({
            total: this.getDataAnalysisEditionStudentCount(editionId),
            passed: from(getCountFromServer(passedQuery)).pipe(map(snapshot => snapshot.data().count)),
            event: this.getEvent(IeeeEvent.DATA_ANALYSIS).pipe(take(1))
        }).pipe(
            map(({total, passed, event}) => {
                const isCurrentEdition = this.getEditionId(event) === editionId;
                const examsOpen = areExamsOpen(isCurrentEdition, getExamsEnd(event));
                const notPassed = total - passed;
                return {
                    total,
                    byStatus: {
                        [StudentStatus.PASSED]: passed,
                        [StudentStatus.IN_PROGRESS]: examsOpen ? notPassed : 0,
                        [StudentStatus.FAILED]: examsOpen ? 0 : notPassed
                    },
                    examsOpen
                };
            })
        );
    }

    // One page of the students of an edition sorted by name, with their status: passed, still taking exams, or
    // failed once the exams closed. Only the students of the page are read
    public getDataAnalysisStudentsPage(
        editionId: string,
        pageSize: number,
        examsOpen: boolean,
        after?: QueryDocumentSnapshot
    ): Observable<DataAnalysisStudentsPage> {
        const constraints: QueryConstraint[] = [orderBy('lastName'), orderBy('firstName'), limit(pageSize)];
        if (after) constraints.push(startAfter(after));

        return from(getDocs(query(this.getDataAnalysisStudentsRef(editionId), ...constraints))).pipe(
            map(snapshot => ({
                students: snapshot.docs.map(studentDoc => {
                    const student = studentDoc.data() as DataAnalysisUser;
                    const row = {...student, enrolledAt: this.toDate(student.enrolledAt)};
                    return {...row, status: getStudentStatus(row, examsOpen)};
                }),
                cursor: snapshot.docs[snapshot.docs.length - 1] ?? null
            }))
        );
    }

    // Anonymous counters of an edition, or null when nobody enrolled in it yet
    public getDataAnalysisMetrics(editionId: string): Observable<DataAnalysisMetrics | null> {
        return from(getDoc(this.getDataAnalysisMetricsRef(editionId))).pipe(
            map(snapshot => snapshot.exists() ? snapshot.data() as DataAnalysisMetrics : null)
        );
    }

    private toDate(date: any): Date {
        return date?.toDate ? date.toDate() : new Date(date);
    }

    // The user's student document in the current edition, or null if they are not enrolled in it
    public getDataAnalysisUser(user: IEEEuser): Observable<DataAnalysisUser | null> {
        return this.getCurrentDataAnalysisEditionId().pipe(
            switchMap(editionId => editionId ? this.getDataAnalysisStudent(editionId, user.email) : of(null))
        );
    }

    // A date is open when it is confirmed and today falls within it
    public isEventDateOpen(eventDate: Event['dates'][EventDate] | null | undefined): boolean {
        return !!eventDate
            && eventDate.status === EventStatus.CONFIRMED
            && this.isEventDateCurrent(eventDate);
    }

    public isInscriptionOpen(event: Event | null): boolean {
        return this.isEventDateOpen(event?.dates?.[EventDate.INSCRIPTION]);
    }

    public getInscriptionEnd(event: Event | null): Date | null {
        const inscriptionDate = event?.dates?.[EventDate.INSCRIPTION];
        return inscriptionDate?.status === EventStatus.CONFIRMED && inscriptionDate.isPeriod
            ? inscriptionDate.lastDate
            : null;
    }

    // Current user, whether they are already enrolled in the current edition and whether the inscription is open
    public getDataAnalysisInscriptionStatus(): Observable<DataAnalysisInscriptionStatus> {
        return forkJoin({
            user: this.authService.getCurrentUser().pipe(take(1)),
            event: this.getEvent(IeeeEvent.DATA_ANALYSIS).pipe(take(1))
        }).pipe(
            switchMap(({user, event}) => {
                const editionId = this.getEditionId(event);
                const enrolled$ = user && editionId
                    ? this.getDataAnalysisStudent(editionId, user.email).pipe(
                        map(student => !!student),
                        catchError(err => {
                            console.error(`getDataAnalysisInscriptionStatus failed: ${err}`);
                            return of(false);
                        }))
                    : of(false);

                return enrolled$.pipe(map(enrolled => ({
                    user,
                    enrolled,
                    edition: editionId,
                    open: this.isInscriptionOpen(event),
                    end: this.getInscriptionEnd(event)
                })));
            })
        );
    }

    // What the student can do with an attempt: take it (starting it, which uses the attempt, when it is the next one),
    // keep taking it while it is started, review it once submitted (only the last attempt is stored), or nothing when
    // it is not their last or next attempt, the exams are closed or they already passed the course
    public getDataAnalysisExam(attempt: number, questionCount: number): Observable<DataAnalysisExamState> {
        return forkJoin({
            user: this.authService.getCurrentUser().pipe(take(1)),
            event: this.getEvent(IeeeEvent.DATA_ANALYSIS).pipe(take(1))
        }).pipe(
            switchMap(({user, event}): Observable<DataAnalysisExamState> => {
                if (!user) return of({access: ExamAccess.LOGIN});

                return this.getDataAnalysisUser(user).pipe(
                    switchMap((student): Observable<DataAnalysisExamState> => {
                        if (!student) return of({access: ExamAccess.INSCRIPTION});
                        if (!this.areDataAnalysisExamsOpen(event)) return of({access: ExamAccess.UNAVAILABLE});

                        const passingThreshold = (event?.passingScore ?? DATA_ANALYSIS_DEFAULT_PASSING_SCORE) / 100;
                        const lastExam = getLastExam(student);
                        if (lastExam && attempt === getExamAttempts(student)) {
                            const exam = {...lastExam, started: this.toDate(lastExam.started)};
                            const access = exam.submitted ? ExamAccess.REVIEW : ExamAccess.OPEN;
                            return of({access, student, exam, passingThreshold});
                        }
                        if (!this.canStartExamAttempt(student, attempt)) return of({access: ExamAccess.UNAVAILABLE});

                        return this.startExamAttempt(questionCount, student, attempt).pipe(
                            map(exam => ({access: ExamAccess.OPEN, student, exam, passingThreshold}))
                        );
                    })
                );
            })
        );
    }

    // The exams open at their start date and time and close when the event ends. Until the exams have a start date
    // they have not started
    public getDataAnalysisExamsPeriod(event: Event | null, now: Date = new Date()): ExamsPeriod {
        if (!event?.examStartDate || now < this.toDate(event.examStartDate)) return ExamsPeriod.NOT_STARTED;
        return areExamsOpen(true, getExamsEnd(event), now) ? ExamsPeriod.OPEN : ExamsPeriod.CLOSED;
    }

    public areDataAnalysisExamsOpen(event: Event | null, now: Date = new Date()): boolean {
        return this.getDataAnalysisExamsPeriod(event, now) === ExamsPeriod.OPEN;
    }

    // When the exams of the current edition start, null when they have no start date
    public getDataAnalysisExamsStart(event: Event | null): Date | null {
        return event?.examStartDate ? this.toDate(event.examStartDate) : null;
    }

    // Only the next attempt can be started, and only once the last one was submitted
    public canStartExamAttempt(student: DataAnalysisUser, attempt: number): boolean {
        const attempts = getExamAttempts(student);
        const lastExam = getLastExam(student);
        return !student.passedCourse
            && attempt === attempts + 1
            && attempt <= DATA_ANALYSIS_EXAM_ATTEMPTS
            && (!lastExam || lastExam.submitted);
    }

    // Starts the attempt and uses it in the same write. It runs in a transaction so that two tabs opening the attempt
    // at the same time get the same exam instead of using two attempts
    private startExamAttempt(questionCount: number, student: DataAnalysisUser, attempt: number): Observable<UserExam> {
        const studentRef = this.getDataAnalysisStudentRef(student.edition, student.email);

        return from(getDocs(this.getDataAnalysisQuestionsRef())).pipe(
            switchMap(snapshot => runTransaction(this.afs, async transaction => {
                const current = (await transaction.get(studentRef)).data() as DataAnalysisUser | undefined;
                if (!current) throw new Error('startExamAttempt failed: the student does not exist');

                const lastExam = getLastExam(current);
                if (lastExam && !lastExam.submitted && getExamAttempts(current) === attempt) {
                    return {...lastExam, started: this.toDate(lastExam.started)};
                }
                if (!this.canStartExamAttempt(current, attempt)) {
                    throw new Error(`startExamAttempt failed: attempt ${attempt} can not be started`);
                }

                const exam: UserExam = {
                    passed: false,
                    submitted: false,
                    started: new Date(),
                    questions: this.selectRandom(snapshot.docs.map(questionDoc => questionDoc.data() as Question), questionCount)
                };
                transaction.update(studentRef, {currentExam: exam, examAttempts: attempt});
                return exam;
            }))
        );
    }

    // QUESTION POOL (admin)

    // Every question of the pool, sorted by id
    public getDataAnalysisQuestions(): Observable<Question[]> {
        return from(getDocs(this.getDataAnalysisQuestionsRef())).pipe(
            map(snapshot => snapshot.docs
                .map(questionDoc => questionDoc.data() as Question)
                .sort((a, b) => a.id - b.id))
        );
    }

    // Adds a question to the pool and returns it with the id it was saved with
    public createDataAnalysisQuestion(draft: QuestionDraft): Observable<Question> {
        const lastQuestion = query(
            this.getDataAnalysisQuestionsRef(), orderBy('id', 'desc'), limit(1));

        return from(getDocs(lastQuestion)).pipe(
            map(snapshot => snapshot.empty ? 1 : (snapshot.docs[0].data() as Question).id + 1),
            switchMap(firstId => runTransaction(this.afs, async transaction => {

                let id = firstId;
                while((await transaction.get(this.getDataAnalysisQuestionRef(id))).exists()) id++;

                const question = this.toStoredQuestion({...draft, id});
                transaction.set(this.getDataAnalysisQuestionRef(id), question);
                return question;
            }))
        );
    }

    // Replaces the whole question. The exams already generated keep their own copy of it
    public updateDataAnalysisQuestion(question: Question): Observable<void> {
        return from(setDoc(this.getDataAnalysisQuestionRef(question.id), this.toStoredQuestion(question)));
    }

    // Its images stay in the storage: the exams already submitted still show them in their review
    public deleteDataAnalysisQuestion(id: number): Observable<void> {
        return from(deleteDoc(this.getDataAnalysisQuestionRef(id)));
    }

    // Uploads an image for a question or one of its answers and returns its public URL
    public uploadDataAnalysisQuestionImage(file: File): Observable<string> {
        const name = file.name.replace(/[^a-zA-Z0-9.\-_]+/g, '-');
        const path = `${EventService.questionImagesFolder}/${Date.now()}-${name}`;
        return from(this.storageService.upload(path, file, file.type));
    }

    // The question as it is stored: trimmed texts, no answer selected, and no empty fields (Firestore rejects undefined)
    private toStoredQuestion(question: Question): Question {
        const stored: Question = {
            id: question.id,
            question: question.question.trim(),
            answers: question.answers.map(answer => {
                const stored: Answer = {answer: answer.answer.trim(), isCorrect: answer.isCorrect, selected: false};
                if (answer.image) stored.image = EventService.toStoredImage(answer.image);
                return stored;
            })
        };
        if (question.images?.length) stored.images = question.images.map(EventService.toStoredImage);
        return stored;
    }

    private static toStoredImage({url, alt}: QuestionImage): QuestionImage {
        return alt?.trim() ? {url, alt: alt.trim()} : {url};
    }

    // Takes at most the questions in the pool: with fewer than questionCount the exam is shorter, never broken
    private selectRandom(questions: Question[], questionCount: number): Question[] {
        const toReturn: Question[] = [];
        while (questionCount > 0 && questions.length > 0) {
            const randInt = Math.floor(Math.random() * questions.length);
            toReturn.push(questions[randInt]);
            questions.splice(randInt, 1);
            questionCount--;
        }
        return toReturn;
    }

    // The student document already knows its edition, so the exam is saved there even if a new edition starts meanwhile.
    // A started exam can be submitted any time until the exams end
    public submitExam(student: DataAnalysisUser, exam: UserExam): Observable<void> {
        return this.getEvent(IeeeEvent.DATA_ANALYSIS).pipe(
            take(1),
            switchMap(event => {
                const submittedAt = new Date();
                if (!this.areDataAnalysisExamsOpen(event, submittedAt)) return throwError(() => new ExamsClosedError());

                return from(updateDoc(
                    this.getDataAnalysisStudentRef(student.edition, student.email),
                    {
                        currentExam: {...exam, submitted: true, submittedAt},
                        // A failed exam never takes back a passed course
                        passedCourse: exam.passed || student.passedCourse
                    }
                ));
            })
        );
    }

    // Saves the student's certificate as a PNG. The storage is on another origin, so the file is fetched as a blob:
    // a plain <a download> to a cross-origin URL is ignored by browsers and just opens the image
    public downloadDataAnalysisCertificate(student: DataAnalysisUser): Observable<void> {
        if (!student.certificateUrl) {
            return throwError(() => new Error('downloadDataAnalysisCertificate failed: the student has no certificate'));
        }

        return from(fetch(student.certificateUrl)).pipe(
            switchMap(response => {
                if (!response.ok) throw new Error(`downloadDataAnalysisCertificate failed: HTTP ${response.status}`);
                return from(response.blob());
            }),
            map(blob => {
                const url = URL.createObjectURL(blob);
                const link = document.createElement('a');
                link.href = url;
                link.download = `Certificado Data Analysis - ${student.firstName} ${student.lastName}.png`;
                link.click();
                // Revoked on the next tick: some browsers start reading the blob after click() returns
                setTimeout(() => URL.revokeObjectURL(url));
            })
        );
    }

    public normalizeDate(date: any): Date {
        let aux: Date;
        if (date?.toDate) aux = date.toDate();
        else if (date instanceof Date) aux = date;
        else aux = new Date(date);

        return new Date(
            aux.getFullYear(),
            aux.getMonth(),
            aux.getDate()
        );
    }

    // A question is correct when the selected option is the one marked as correct (same rule as the exam review)
    public evaluateExam(questions: Question[], approved_threshold: number): boolean {
        const correctCount = questions.filter(q => q.answers.some(a => a.selected && a.isCorrect)).length;
        return (correctCount / questions.length) >= approved_threshold;
    }
}
