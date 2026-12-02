import {Component, OnDestroy, OnInit} from '@angular/core';
import {MDBModalService} from 'angular-bootstrap-md';
import {filter, Subscription, switchMap, take, tap} from 'rxjs';
import {AuthService} from 'src/app/core/services/authorization/auth.service';
import {AuthorBioService} from 'src/app/core/services/author-bio/author-bio.service';
import {AlertModalComponent, AlertModalType} from 'src/app/shared/components/alert-modal/alert-modal.component';
import {AUTHOR_BIO_MAX_LENGTH} from 'src/app/shared/models/author-bio/author-bio';
import {IEEEuser} from 'src/app/shared/models/ieee-user/ieee-user';

@Component({
    selector: 'app-biography',
    templateUrl: './biography.component.html',
    styleUrls: ['./biography.component.css']
})
export class BiographyComponent implements OnInit, OnDestroy {

    readonly MAX_LENGTH = AUTHOR_BIO_MAX_LENGTH;

    user: IEEEuser;
    actual: string = '';
    changes: string = '';

    loading: boolean = true;
    saving: boolean = false;
    deleting: boolean = false;
    shake: boolean;

    private subscription: Subscription;

    constructor(private authService: AuthService, private authorBioService: AuthorBioService, private modalService: MDBModalService) { }

    ngOnInit(): void {
        this.subscription = this.authService.getCurrentUser().pipe(
            filter(user => !!user),
            tap(user => this.user = user),
            switchMap(user => this.authorBioService.getBio(user.uID))
        ).subscribe({
            next: (bio) => {
                this.actual = bio?.bio ?? '';
                this.changes = this.actual;
                this.loading = false;
            },
            error: (err) => {
                this.loading = false;
                this.openAlertModal('error', this.getErrorMessage(err, 'BIOGRAPHY_LOAD'));
            }
        });
    }

    ngOnDestroy(): void {
        this.subscription?.unsubscribe();
    }

    // Firebase updates

    saveBio(): void {
        if (!this.canSave()) return;
        this.saving = true;
        this.authorBioService.saveBio(this.user, this.changes).subscribe({
            next: (saved) => {
                this.actual = saved.bio;
                this.changes = saved.bio;
                this.saving = false;
                this.openAlertModal('success', 'PROFILE.MESSAGES.BIOGRAPHY_SAVED');
            },
            error: (err) => {
                this.saving = false;
                this.openAlertModal('error', this.getErrorMessage(err, 'BIOGRAPHY_SAVE'));
            }
        });
    }

    confirmDeleteBio(): void {
        if (!this.hasBio()) return;
        const modalRef = this.modalService.show(AlertModalComponent, {
            data: {
                type: 'warning',
                message: 'PROFILE.MESSAGES.BIOGRAPHY_DELETE_CONFIRM',
                confirmText: 'PROFILE.BUTTONS.DELETE_BIOGRAPHY'
            },
            class: 'modal-dialog-centered',
        });
        (modalRef.content as AlertModalComponent).confirmed.pipe(take(1)).subscribe(() => this.deleteBio());
    }

    deleteBio(): void {
        if (!this.hasBio()) return;
        this.deleting = true;
        this.authorBioService.deleteBio(this.user.uID).subscribe({
            next: () => {
                this.actual = '';
                this.changes = '';
                this.deleting = false;
                this.openAlertModal('success', 'PROFILE.MESSAGES.BIOGRAPHY_DELETED');
            },
            error: (err) => {
                this.deleting = false;
                this.openAlertModal('error', this.getErrorMessage(err, 'BIOGRAPHY_DELETE'));
            }
        });
    }

    // Local updates

    discardChanges(): void {
        this.changes = this.actual;
        this.shake = true;
        setTimeout(() => this.shake = false, 400);
    }

    // Utils

    hasChange(): boolean {
        return this.actual !== this.changes;
    }

    hasBio(): boolean {
        return this.actual.trim() !== '';
    }

    canSave(): boolean {
        return !this.saving && this.hasChange() && this.changes.trim() !== '' && this.changes.length <= this.MAX_LENGTH;
    }

    // Traduce el código de error de Firestore a un mensaje amigable; si no se conoce, usa el genérico de la operación
    getErrorMessage(err: { code?: string }, fallback: string): string {
        const knownErrors: Record<string, string> = {
            'permission-denied': 'BIOGRAPHY_PERMISSION_DENIED',
            'unavailable': 'BIOGRAPHY_UNAVAILABLE'
        };
        console.error(err);
        return `PROFILE.ERRORS.${knownErrors[err?.code] ?? fallback}`;
    }

    openAlertModal(type: AlertModalType, message: string): void {
        this.modalService.show(AlertModalComponent, {
            data: {
                message: message,
                type: type
            },
            class: 'modal-dialog-centered',
        });
    }

}
