import {Component, OnInit} from "@angular/core";
import {
    DATA_ANALYSIS_EXAM_ATTEMPTS,
    DataAnalysisUser,
    ExamsPeriod,
    getExamAttempts,
    getExamsEnd,
    getLastExam
} from "src/app/shared/models/event/data_analysis/exams";
import {take} from "rxjs";
import {Router, ActivatedRoute} from "@angular/router";
import {EventService} from 'src/app/core/services/event/event.service';
import {AuthService} from 'src/app/core/services/authorization/auth.service';
import {IeeeEvent} from "../../../../../shared/models/event/event";

// One card per attempt
interface Exam {
    id: number;
    title: string;
    // It can be started (the next attempt) or continued (the started one)
    available: boolean;
    inProgress: boolean;
    passed: boolean;
    // The last attempt, already submitted: the only one that can be reviewed
    submitted: boolean;
    // Used and failed, or never used before the exams closed
    expired: boolean;
}

@Component({
    selector: "app-exam-list",
    templateUrl: "./exam-list.component.html",
    styleUrls: ["./exam-list.component.css"]
})

export class ExamListComponent implements OnInit {
    exams: Exam[];
    passedCourse = false
    loading = true
    dataAnalysisUser: DataAnalysisUser | null = null;
    examStartDate:Date | null = null;
    // Exact moment the exams open
    examsStart: Date | null = null;
    // Last moment to take the exams, null when the event has no end
    examsEnd: Date | null = null;
    examsPeriod = ExamsPeriod.NOT_STARTED;
    protected readonly ExamsPeriod = ExamsPeriod;
    downloadingCertificate = false;
    certificateDownloadError = false;

    constructor(
        private eventService: EventService,
        private authService: AuthService,
        private router: Router,
        private route: ActivatedRoute
    ) {
    }

    startExam(examId: number) {
        this.router.navigate(['day', examId], {relativeTo: this.route}).then(() => {
        });
    }

    ngOnInit() {
        this.authService.getCurrentUser().pipe(take(1))
            .subscribe(user => {
                if (!user) {
                    this.router.navigate(['/login']).then(() => {
                    });
                    return;
                }
                this.eventService.getDataAnalysisUser(user).subscribe(student => {
                    if (!student) {
                        this.router.navigate(['/data-analysis/inscription']).then(() => {});
                        return;
                    }
                    this.dataAnalysisUser = student;
                    // A passed student always sees the certificate, even if the exam dates are no longer set
                    this.passedCourse = student.passedCourse;
                    this.eventService.getEvent(IeeeEvent.DATA_ANALYSIS).subscribe(event => {
                        if (!event || !event.examStartDate) {
                            this.loading = false;
                            return;
                        }
                        this.examStartDate = this.eventService.normalizeDate(event.examStartDate);
                        this.examsStart = this.eventService.getDataAnalysisExamsStart(event);
                        this.examsEnd = getExamsEnd(event);
                        this.examsPeriod = this.eventService.getDataAnalysisExamsPeriod(event);
                        this.buildExamCards(student);
                        this.loading = false;
                    });
                });
            });
    }

    buildExamCards(student: DataAnalysisUser) {
        const examsOpen = this.examsPeriod === ExamsPeriod.OPEN;
        const attempts = getExamAttempts(student);
        const lastExam = getLastExam(student);

        this.exams = Array.from({length: DATA_ANALYSIS_EXAM_ATTEMPTS}, (_, i) => {
            const attempt = i + 1;
            const isLast = attempt === attempts && !!lastExam;
            const inProgress = isLast && !lastExam.submitted;
            const submitted = isLast && lastExam.submitted;
            return {
                id: attempt,
                title: `${attempt}`,
                available: examsOpen
                    && (inProgress || this.eventService.canStartExamAttempt(student, attempt)),
                inProgress,
                passed: submitted && lastExam.passed,
                submitted,
                expired: (attempt <= attempts && !inProgress && !(submitted && lastExam.passed))
                    || (attempt > attempts && this.examsPeriod === ExamsPeriod.CLOSED)
            };
        });
    }

    downloadCertificate() {
        if (!this.dataAnalysisUser || this.downloadingCertificate) return;

        this.downloadingCertificate = true;
        this.certificateDownloadError = false;
        this.eventService.downloadDataAnalysisCertificate(this.dataAnalysisUser).subscribe({
            next: () => this.downloadingCertificate = false,
            error: err => {
                console.error(`downloadDataAnalysisCertificate failed: ${err}`);
                this.downloadingCertificate = false;
                this.certificateDownloadError = true;
            }
        });
    }

    protected goToHome() {
        this.router.navigate(['/data-analysis']).then(() => {})
    }
}

