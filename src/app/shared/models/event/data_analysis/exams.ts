import {QueryDocumentSnapshot} from "@angular/fire/firestore";
import {Event, EventDate, EventStatus} from "../event";

export type QuestionImage = {
    // Public URL of the image (e.g. uploaded to the storage bucket or under /assets)
    url: string;
    // Description for screen readers and for when the image fails to load
    alt?: string;
}

export type Answer = {
    // Can be empty when the option is only an image
    answer: string;
    // Shown with the text, for options that are code, outputs or charts. Every answer has a text, an image or both
    image?: QuestionImage;
    isCorrect: boolean;
    selected?: boolean;
}

export type Question = {
    id: number;
    question: string;
    // Shown under the question, in order. Copied into the student's exam with the rest of the question
    images?: QuestionImage[];
    answers: Answer[];
}

// A question as the admin writes it, before it has an id
export type QuestionDraft = Omit<Question, 'id'>;

export type UserExam = {
    passed: boolean;
    submitted: boolean;
    started: Date;
    // Any moment before the exams end: a started exam stays open until then
    submittedAt?: Date;
    questions: Question[];
}

// Stored in events/DATA_ANALYSIS/editions/{edition}/students/{email}
export type DataAnalysisUser = {
    email: string;
    edition: string;
    firstName: string;
    lastName: string;
    enrolledAt: Date;
    termsAcceptedAt: Date;
    sponsorDataSharing: boolean;
    // Only stored when the user agreed to share their data with sponsors
    linkedin?: string;
    // Last attempt (the only one stored), started or submitted. Only counts when examAttempts > 0
    currentExam?: UserExam;
    // Attempts used, missing means 0. An attempt is used when the exam is started, and the started exam is the only one
    // the student can take until they submit it
    examAttempts?: number;
    passedCourse: boolean;
    // Public URL of the certificate (PNG under data_analysis/certificates in the storage). Written by
    // scripts/certificates/generate_certificates.py once the student passed the course; missing until then
    certificateUrl?: string;
}

// Attempts each student has to pass, taken whenever they want until the exams end
export const DATA_ANALYSIS_EXAM_ATTEMPTS = 7;

// Questions taken at random from the pool for each exam
export const DATA_ANALYSIS_EXAM_QUESTION_COUNT = 12;

// Percentage of correct answers needed to pass, when the event does not define one
export const DATA_ANALYSIS_DEFAULT_PASSING_SCORE = 83;

// Where the exams of the current edition are: before their start date, open, or closed when the event ended
export enum ExamsPeriod {
    NOT_STARTED = 'NOT_STARTED',
    OPEN = 'OPEN',
    CLOSED = 'CLOSED'
}

export enum ExamAccess {
    LOGIN = 'LOGIN',
    INSCRIPTION = 'INSCRIPTION',
    // Not the attempt the student can take or review, the exams are closed or the student already passed the course
    UNAVAILABLE = 'UNAVAILABLE',
    OPEN = 'OPEN',
    REVIEW = 'REVIEW'
}

export type DataAnalysisExamState =
    | { access: ExamAccess.LOGIN | ExamAccess.INSCRIPTION | ExamAccess.UNAVAILABLE }
    | {
        access: ExamAccess.OPEN | ExamAccess.REVIEW;
        student: DataAnalysisUser;
        exam: UserExam;
        // Share of correct answers needed to pass (0-1)
        passingThreshold: number;
    };

export class ExamsClosedError extends Error {
    constructor() {
        super('The exams ended: the exam can no longer be started or submitted');
    }
}

export enum StudentStatus {
    PASSED = 'PASSED',
    // Has not passed yet but the exams are still open
    IN_PROGRESS = 'IN_PROGRESS',
    // Did not pass and the exams are closed
    FAILED = 'FAILED'
}

export type DataAnalysisStudentRow = DataAnalysisUser & {
    status: StudentStatus;
};

export type DataAnalysisStudentsPage = {
    students: DataAnalysisStudentRow[];
    // Last student of the page, from where the next page starts; null when the page is empty
    cursor: QueryDocumentSnapshot | null;
};

export type DataAnalysisStudentsSummary = {
    total: number;
    byStatus: Record<StudentStatus, number>;
    // Whether the students that have not passed can still take exams
    examsOpen: boolean;
};

// The exams end with the event (the course): its end date and time, or null when the event is not a confirmed period
export const getExamsEnd = (event: Event | null): Date | null => {
    const eventDate = event?.dates?.[EventDate.EVENT];
    return eventDate?.status === EventStatus.CONFIRMED && eventDate.isPeriod ? eventDate.lastDate : null;
};

export const getExamAttempts = (student: DataAnalysisUser): number => student.examAttempts ?? 0;

// The last attempt, if the student used any. An exam stored without attempts is from before they were counted
export const getLastExam = (student: DataAnalysisUser): UserExam | null =>
    getExamAttempts(student) > 0 ? student.currentExam ?? null : null;

// Students of past editions can no longer take exams. In the current edition the exams stay open until the event
// ends (or indefinitely while it has no end)
export const areExamsOpen = (isCurrentEdition: boolean, examsEnd: Date | null, now: Date = new Date()): boolean =>
    isCurrentEdition && (!examsEnd || now <= examsEnd);

export const getStudentStatus = (student: DataAnalysisUser, examsOpen: boolean): StudentStatus => {
    if (student.passedCourse) return StudentStatus.PASSED;
    return examsOpen ? StudentStatus.IN_PROGRESS : StudentStatus.FAILED;
};
