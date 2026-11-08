import colors from "../../colors";
import log from "../../log";
import Helper from "../../helper";
import type {AuthHandler} from "../auth";

// Compared against when there is no real hash, so a missing account takes as
// long to reject as a wrong password and cannot be told apart by timing.
const DUMMY_HASH = "$2a$11$e7u11NHSSntgPAVqv1Z7He0wGUhs52R/.2EGTjPf79.kNAMm9GBf2";

const localAuth: AuthHandler = (_manager, client, user, password, callback) => {
	const rejectAfterDummyCompare = () => {
		Helper.password.compare(password || "", DUMMY_HASH).then(
			() => callback(false),
			() => callback(false)
		);
	};

	// If no user is found, or if the client has not provided a password,
	// fail the authentication
	if (!client || !password) {
		return rejectAfterDummyCompare();
	}

	// If this user has no password set, fail the authentication
	if (!client.config.password) {
		log.error(
			`User ${colors.bold(
				user
			)} with no local password set tried to sign in. (Probably a LDAP user)`
		);
		return rejectAfterDummyCompare();
	}

	Helper.password.compare(password, client.config.password).then(
		(matching) => {
			if (matching && Helper.password.requiresUpdate(client.config.password)) {
				const hash = Helper.password.hash(password);

				client.setPassword(hash, (success) => {
					if (success) {
						log.info(
							`User ${colors.bold(
								client.name
							)} logged in and their hashed password has been updated to match new security requirements`
						);
					}
				});
			}

			callback(matching);
		},
		(error) => {
			log.error(`Error while checking users password. Error: ${error}`);
			callback(false);
		}
	);
};

export default {
	moduleName: "local",
	auth: localAuth,
	isEnabled: () => true,
};
